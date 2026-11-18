const DB_NAME = "event-register";
const DB_VERSION = 1;
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const PRODUCTS_MARKER = "event-register-products-v1";
const SALES_MARKER = "event-register-sales-v1";
const PRODUCT_HEADERS = ["product_id", "name", "price", "active", "updated_at"];
const SALES_HEADERS = [
  "purchase_id",
  "purchased_at",
  "product_id",
  "product_name",
  "quantity",
  "unit_price",
  "line_total",
  "purchase_total",
  "memo",
];

const state = {
  products: [],
  sales: [],
  cart: new Map(),
  activePage: "register",
  accessToken: "",
  syncing: false,
  syncError: "",
  syncPromise: null,
  driveFiles: {},
  toastTimer: 0,
};

const $ = (selector) => document.querySelector(selector);
const yen = new Intl.NumberFormat("ja-JP", { style: "currency", currency: "JPY", maximumFractionDigits: 0 });

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      database.createObjectStore("products", { keyPath: "id" });
      database.createObjectStore("sales", { keyPath: "id" });
      database.createObjectStore("operations", { keyPath: "sequence", autoIncrement: true });
      database.createObjectStore("settings", { keyPath: "key" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("端末内のデータベースを開けませんでした。"));
  });
}

async function databaseRequest(storeName, mode, action) {
  const database = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, mode);
    const request = action(transaction.objectStore(storeName));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("端末内データの読み書きに失敗しました。"));
    transaction.oncomplete = () => database.close();
    transaction.onerror = () => reject(transaction.error || new Error("端末内データの読み書きに失敗しました。"));
  });
}

async function readAll(storeName) {
  return (await databaseRequest(storeName, "readonly", (store) => store.getAll())) || [];
}

async function readSetting(key) {
  const result = await databaseRequest("settings", "readonly", (store) => store.get(key));
  return result ? result.value : undefined;
}

async function saveSetting(key, value) {
  await databaseRequest("settings", "readwrite", (store) => store.put({ key, value }));
}

async function saveProduct(product, operationType = "upsertProduct") {
  if (state.syncing) throw new Error("Drive同期中は商品を変更できません。同期完了後にもう一度お試しください。");
  const database = await openDatabase();
  if (state.syncing) {
    database.close();
    throw new Error("Drive同期中は商品を変更できません。同期完了後にもう一度お試しください。");
  }
  await new Promise((resolve, reject) => {
    const transaction = database.transaction(["products", "operations"], "readwrite");
    transaction.objectStore("products").put(product);
    transaction.objectStore("operations").add({ type: operationType, product });
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("商品を保存できませんでした。"));
  });
  database.close();
}

async function saveSale(sale) {
  if (state.syncing) throw new Error("Drive同期中です。同期完了後に購入を確定してください。");
  const database = await openDatabase();
  if (state.syncing) {
    database.close();
    throw new Error("Drive同期中です。同期完了後に購入を確定してください。");
  }
  await new Promise((resolve, reject) => {
    const transaction = database.transaction(["sales", "operations"], "readwrite");
    transaction.objectStore("sales").put(sale);
    transaction.objectStore("operations").add({ type: "upsertSale", sale });
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("購入情報を保存できませんでした。"));
  });
  database.close();
}

async function deleteSale(saleId) {
  if (state.syncing) throw new Error("Drive同期中はログを削除できません。同期完了後にもう一度お試しください。");
  const database = await openDatabase();
  if (state.syncing) {
    database.close();
    throw new Error("Drive同期中はログを削除できません。同期完了後にもう一度お試しください。");
  }
  await new Promise((resolve, reject) => {
    const transaction = database.transaction(["sales", "operations"], "readwrite");
    transaction.objectStore("sales").delete(saleId);
    transaction.objectStore("operations").add({ type: "deleteSale", saleId });
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("購入ログを削除できませんでした。"));
  });
  database.close();
}

async function removeOperations(sequences) {
  const database = await openDatabase();
  await new Promise((resolve, reject) => {
    const transaction = database.transaction("operations", "readwrite");
    const store = transaction.objectStore("operations");
    for (const sequence of sequences) store.delete(sequence);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("同期済み操作を整理できませんでした。"));
  });
  database.close();
}

function makeId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

function csvCell(value) {
  const text = String(value ?? "");
  const spreadsheetSafeText = /^[=+\-@]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(spreadsheetSafeText)
    ? `"${spreadsheetSafeText.replace(/"/g, '""')}"`
    : spreadsheetSafeText;
}

function spreadsheetText(value) {
  return /^'[=+\-@]/.test(value) ? value.slice(1) : value;
}

function toCsv(headers, rows) {
  return `\uFEFF${[headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

function parseCsv(text, expectedHeaders) {
  const input = text.replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    if (quoted) {
      if (character === '"' && input[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else if (character === '"') {
        quoted = false;
      } else {
        cell += character;
      }
    } else if (character === '"' && cell.length === 0) {
      quoted = true;
    } else if (character === ",") {
      row.push(cell);
      cell = "";
    } else if (character === "\n" || character === "\r") {
      if (character === "\r" && input[index + 1] === "\n") index += 1;
      row.push(cell);
      if (row.some((value) => value !== "")) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += character;
    }
  }
  if (cell !== "" || row.length > 0) {
    row.push(cell);
    if (row.some((value) => value !== "")) rows.push(row);
  }
  if (quoted) throw new Error("CSVの引用符が閉じられていません。Google DriveのCSVを確認してください。");
  if (rows.length === 0) {
    if (expectedHeaders) throw new Error("CSVの見出しがありません。Google DriveのCSVを確認してください。");
    return [];
  }
  const headers = rows[0];
  if (headers.some((header) => !header) || new Set(headers).size !== headers.length) {
    throw new Error("CSVの見出しが不正です。Google DriveのCSVを確認してください。");
  }
  if (
    expectedHeaders
    && (headers.length !== expectedHeaders.length || expectedHeaders.some((header, index) => headers[index] !== header))
  ) {
    throw new Error("CSVの形式が異なります。Google DriveのCSVを確認してください。");
  }
  return rows.slice(1).map((values) => {
    if (values.length !== headers.length) throw new Error("CSVの列数が不正です。Google DriveのCSVを確認してください。");
    return Object.fromEntries(headers.map((header, index) => [header, values[index]]));
  });
}

function productCsv(products) {
  const rows = [...products.values()].sort((a, b) => a.name.localeCompare(b.name, "ja")).map((product) => [
    product.id,
    product.name,
    product.price,
    product.active ? "true" : "false",
    product.updatedAt,
  ]);
  return toCsv(PRODUCT_HEADERS, rows);
}

function salesCsv(sales) {
  const rows = [];
  for (const sale of [...sales.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    for (const item of sale.items) {
      rows.push([
        sale.id,
        sale.createdAt,
        item.productId,
        item.name,
        item.quantity,
        item.unitPrice,
        item.quantity * item.unitPrice,
        sale.total,
        sale.memo,
      ]);
    }
  }
  return toCsv(SALES_HEADERS, rows);
}

function productsFromCsv(text) {
  const products = parseCsv(text, PRODUCT_HEADERS).filter((row) => row.product_id).map((row) => {
    const price = Number(row.price);
    if (!row.name.trim() || !Number.isSafeInteger(price) || price < 0 || !["true", "false"].includes(row.active)) {
      throw new Error("商品CSVの内容が不正です。Google DriveのCSVを確認してください。");
    }
    return {
      id: row.product_id,
      name: spreadsheetText(row.name),
      price,
      active: row.active === "true",
      updatedAt: row.updated_at || new Date(0).toISOString(),
    };
  });
  if (new Set(products.map((product) => product.id)).size !== products.length) {
    throw new Error("商品CSVに重複した商品IDがあります。Google DriveのCSVを確認してください。");
  }
  return products;
}

function salesFromCsv(text) {
  const grouped = new Map();
  for (const row of parseCsv(text, SALES_HEADERS)) {
    if (!row.purchase_id) continue;
    const quantity = Number(row.quantity);
    const unitPrice = Number(row.unit_price);
    const lineTotal = Number(row.line_total);
    const purchaseTotal = Number(row.purchase_total);
    if (
      !row.purchased_at
      || Number.isNaN(Date.parse(row.purchased_at))
      || !row.product_id
      || !row.product_name.trim()
      || !Number.isSafeInteger(quantity)
      || quantity < 1
      || !Number.isSafeInteger(unitPrice)
      || unitPrice < 0
      || !Number.isSafeInteger(quantity * unitPrice)
      || lineTotal !== quantity * unitPrice
      || !Number.isSafeInteger(purchaseTotal)
      || purchaseTotal < 0
    ) {
      throw new Error("購入ログCSVの内容が不正です。Google DriveのCSVを確認してください。");
    }
    let sale = grouped.get(row.purchase_id);
    if (!sale) {
      sale = {
        id: row.purchase_id,
        createdAt: row.purchased_at,
        total: purchaseTotal,
        memo: spreadsheetText(row.memo || ""),
        items: [],
      };
      grouped.set(row.purchase_id, sale);
    } else if (
      sale.createdAt !== row.purchased_at
      || sale.total !== purchaseTotal
      || sale.memo !== spreadsheetText(row.memo || "")
    ) {
      throw new Error("購入ログCSVの購入情報に不整合があります。Google DriveのCSVを確認してください。");
    }
    sale.items.push({
      productId: row.product_id,
      name: spreadsheetText(row.product_name),
      quantity,
      unitPrice,
    });
  }
  const sales = [...grouped.values()];
  if (sales.some((sale) => sale.items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0) !== sale.total)) {
    throw new Error("購入ログCSVの合計金額に不整合があります。Google DriveのCSVを確認してください。");
  }
  return sales;
}

async function refreshState() {
  [state.products, state.sales] = await Promise.all([readAll("products"), readAll("sales")]);
  state.products.sort((a, b) => a.name.localeCompare(b.name, "ja"));
  state.sales.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const operations = await readAll("operations");
  render();
  updateSyncStatus(operations.length);
}

function updateSyncStatus(pendingCount) {
  const hasDrive = Boolean(state.driveFiles.products && state.driveFiles.sales);
  $("#syncStatus").textContent = state.syncing
    ? "Google Driveと同期中…"
    : state.syncError
      ? "Drive同期エラー"
      : hasDrive
        ? "Google Driveに接続済み"
        : "この端末に保存します";
  $("#syncButton").textContent = hasDrive ? "今すぐ同期" : "Driveに接続";
  $("#syncButton").disabled = state.syncing;
  $("#pendingStatus").textContent = pendingCount > 0 ? `未同期 ${pendingCount}件` : "";
  $("#confirmPurchase").disabled = state.syncing;
}

function formatDate(value) {
  return new Intl.DateTimeFormat("ja-JP", {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

function cartTotal() {
  return [...state.cart.entries()].reduce((total, [id, quantity]) => {
    const product = state.products.find((item) => item.id === id && item.active);
    return total + (product ? product.price * quantity : 0);
  }, 0);
}

function render() {
  renderProducts();
  renderCartBar();
  renderCheckout();
  renderProductManager();
  renderSales();
  renderReport();
}

function renderProducts() {
  const activeProducts = state.products.filter((product) => product.active);
  $("#productGrid").innerHTML = activeProducts.length
    ? activeProducts.map((product) => `
        <button class="product-card" type="button" data-action="add-to-cart" data-id="${escapeHtml(product.id)}">
          <strong>${escapeHtml(product.name)}</strong>
          <span>${yen.format(product.price)}</span>
        </button>`).join("")
    : '<div class="empty-state">商品がありません。<br>「商品」から商品を登録してください。</div>';
}

function renderCartBar() {
  const quantity = [...state.cart.values()].reduce((sum, value) => sum + value, 0);
  $("#cartCount").textContent = `${quantity}点`;
  $("#cartTotal").textContent = yen.format(cartTotal());
  $("#goCheckout").disabled = quantity === 0;
}

function renderCheckout() {
  const entries = [...state.cart.entries()].map(([id, quantity]) => ({
    product: state.products.find((item) => item.id === id && item.active),
    quantity,
  })).filter((entry) => entry.product);
  $("#checkoutItems").innerHTML = entries.length
    ? entries.map(({ product, quantity }) => `
        <div class="checkout-item">
          <div class="checkout-item-main">
            <strong>${escapeHtml(product.name)}</strong>
            <span>${yen.format(product.price * quantity)}</span>
          </div>
          <div class="quantity-controls">
            <button type="button" aria-label="${escapeHtml(product.name)}を1点減らす" data-action="decrease" data-id="${escapeHtml(product.id)}">−</button>
            <span>${quantity}</span>
            <button type="button" aria-label="${escapeHtml(product.name)}を1点増やす" data-action="increase" data-id="${escapeHtml(product.id)}">＋</button>
            <button type="button" aria-label="${escapeHtml(product.name)}を削除" data-action="remove-from-cart" data-id="${escapeHtml(product.id)}">削除</button>
          </div>
        </div>`).join("")
    : '<div class="empty-state">商品を選択してください。</div>';
  $("#checkoutTotal").textContent = yen.format(cartTotal());
}

function renderProductManager() {
  $("#manageProducts").innerHTML = state.products.length
    ? state.products.map((product) => `
        <div class="product-row">
          <div class="product-row-info">
            <strong>${escapeHtml(product.name)}</strong>
            <span>${yen.format(product.price)}${product.active ? "" : " ・販売停止中"}</span>
          </div>
          <button class="button button-secondary" type="button" data-action="edit-product" data-id="${escapeHtml(product.id)}">編集</button>
        </div>`).join("")
    : '<div class="empty-state">登録済みの商品はありません。</div>';
}

function renderSales() {
  $("#salesList").innerHTML = state.sales.length
    ? state.sales.map((sale) => `
        <article class="sale-card">
          <div class="sale-heading">
            <div>
              <time datetime="${escapeHtml(sale.createdAt)}">${escapeHtml(formatDate(sale.createdAt))}</time>
              <ul class="sale-items">${sale.items.map((item) => `<li>${escapeHtml(item.name)} × ${item.quantity}（${yen.format(item.unitPrice)}）</li>`).join("")}</ul>
            </div>
            <strong class="sale-total">${yen.format(sale.total)}</strong>
          </div>
          ${sale.memo ? `<p class="sale-memo">${escapeHtml(sale.memo)}</p>` : ""}
          <div class="sale-actions">
            <button class="button button-danger" type="button" data-action="delete-sale" data-id="${escapeHtml(sale.id)}">このログを削除</button>
          </div>
        </article>`).join("")
    : '<div class="empty-state">購入ログはまだありません。</div>';
}

function renderReport() {
  const total = state.sales.reduce((sum, sale) => sum + sale.total, 0);
  const items = new Map();
  for (const sale of state.sales) {
    for (const item of sale.items) {
      const entry = items.get(item.productId) || { name: item.name, quantity: 0, total: 0 };
      entry.quantity += item.quantity;
      entry.total += item.quantity * item.unitPrice;
      items.set(item.productId, entry);
    }
  }
  $("#reportTotal").textContent = yen.format(total);
  const rows = [...items.values()].sort((a, b) => b.total - a.total);
  $("#productReport").innerHTML = rows.length
    ? rows.map((item) => `
        <div class="report-row">
          <span><strong>${escapeHtml(item.name)}</strong><br>${item.quantity}点</span>
          <span>${yen.format(item.total)}</span>
        </div>`).join("")
    : '<div class="empty-state">売上はまだありません。</div>';
}

function showPage(name) {
  state.activePage = name;
  document.querySelectorAll(".tab").forEach((tab) => tab.classList.toggle("is-active", tab.dataset.page === name));
  document.querySelectorAll("main .page").forEach((page) => {
    page.hidden = page.id !== `page-${name}`;
  });
  $(".checkout-bar").hidden = name !== "register";
}

function showToast(message, isError = false) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.toggle("is-error", isError);
  toast.hidden = false;
  window.clearTimeout(state.toastTimer);
  state.toastTimer = window.setTimeout(() => {
    toast.hidden = true;
  }, 4200);
}

function openProductDialog(product = null) {
  $("#productDialogTitle").textContent = product ? "商品を編集" : "商品を追加";
  $("#productId").value = product?.id || "";
  $("#productName").value = product?.name || "";
  $("#productPrice").value = product ? String(product.price) : "";
  $("#deactivateProduct").hidden = !product || !product.active;
  $("#deactivateProduct").dataset.id = product?.id || "";
  $("#productDialog").showModal();
  $("#productName").focus();
}

function requestDriveToken(clientId) {
  return new Promise((resolve, reject) => {
    if (!window.google?.accounts?.oauth2) {
      reject(new Error("Google認証を読み込んでいます。数秒待ってから再度お試しください。"));
      return;
    }
    try {
      const tokenClient = window.google.accounts.oauth2.initTokenClient({
        client_id: clientId,
        scope: DRIVE_SCOPE,
        callback: (response) => {
          if (response.error) {
            reject(new Error(`Google認可に失敗しました: ${response.error}`));
            return;
          }
          state.accessToken = response.access_token;
          resolve();
        },
        error_callback: (error) => reject(new Error(error.message || "Google認可を完了できませんでした。")),
      });
      tokenClient.requestAccessToken({ prompt: "" });
    } catch (error) {
      reject(new Error(error.message || "Google認可を開始できませんでした。"));
    }
  });
}

async function driveRequest(url, options = {}) {
  if (!state.accessToken) throw new Error("Google Driveに接続してください。");
  const response = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${state.accessToken}`,
      ...(options.headers || {}),
    },
  });
  if (!response.ok) {
    const detail = await response.text();
    if (response.status === 401) state.accessToken = "";
    throw new Error(`Google Driveとの通信に失敗しました（${response.status}）。${detail.slice(0, 180)}`);
  }
  return response;
}

async function findOrCreateDriveFile(marker, name, initialContent) {
  const savedId = await readSetting(`${marker}FileId`);
  if (savedId) {
    try {
      const response = await driveRequest(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(savedId)}?fields=id,name,version`);
      const metadata = await response.json();
      return metadata.id;
    } catch (error) {
      if (!error.message.includes("(404)")) throw error;
      await saveSetting(`${marker}FileId`, "");
    }
  }
  const query = encodeURIComponent(`appProperties has { key='eventRegisterType' and value='${marker}' } and trashed=false`);
  const listResponse = await driveRequest(`https://www.googleapis.com/drive/v3/files?q=${query}&spaces=drive&fields=files(id,name,version)&pageSize=10`);
  const list = await listResponse.json();
  if (list.files?.length) {
    await saveSetting(`${marker}FileId`, list.files[0].id);
    return list.files[0].id;
  }
  const boundary = `event-register-${makeId()}`;
  const metadata = {
    name,
    mimeType: "text/csv",
    appProperties: { eventRegisterType: marker },
  };
  const body = [
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    JSON.stringify(metadata),
    `--${boundary}`,
    "Content-Type: text/csv; charset=UTF-8",
    "",
    initialContent,
    `--${boundary}--`,
    "",
  ].join("\r\n");
  const createResponse = await driveRequest("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name", {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  });
  const created = await createResponse.json();
  await saveSetting(`${marker}FileId`, created.id);
  return created.id;
}

async function readDriveCsv(fileId) {
  const response = await driveRequest(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`);
  return response.text();
}

async function writeDriveCsv(fileId, content) {
  await driveRequest(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=media`, {
    method: "PATCH",
    headers: { "Content-Type": "text/csv; charset=UTF-8" },
    body: content,
  });
}

function applyOperations(products, sales, operations) {
  for (const operation of operations) {
    if (operation.type === "upsertProduct") products.set(operation.product.id, operation.product);
    if (operation.type === "deleteProduct") products.delete(operation.productId);
    if (operation.type === "upsertSale") sales.set(operation.sale.id, operation.sale);
    if (operation.type === "deleteSale") sales.delete(operation.saleId);
  }
}

async function performDriveSync() {
  const operations = await readAll("operations");
  const productsMap = new Map();
  const salesMap = new Map();
  const productsFileId = await findOrCreateDriveFile(PRODUCTS_MARKER, "event-register-products.csv", toCsv(PRODUCT_HEADERS, []));
  const salesFileId = await findOrCreateDriveFile(SALES_MARKER, "event-register-sales.csv", toCsv(SALES_HEADERS, []));
  state.driveFiles = { products: productsFileId, sales: salesFileId };

  for (const product of productsFromCsv(await readDriveCsv(productsFileId))) productsMap.set(product.id, product);
  for (const sale of salesFromCsv(await readDriveCsv(salesFileId))) salesMap.set(sale.id, sale);
  applyOperations(productsMap, salesMap, operations);

  if (operations.length > 0) {
    await writeDriveCsv(productsFileId, productCsv(productsMap));
    await writeDriveCsv(salesFileId, salesCsv(salesMap));
    await removeOperations(operations.map((operation) => operation.sequence));
  }
  applyOperations(productsMap, salesMap, await readAll("operations"));

  const database = await openDatabase();
  await new Promise((resolve, reject) => {
    const transaction = database.transaction(["products", "sales"], "readwrite");
    const productStore = transaction.objectStore("products");
    const saleStore = transaction.objectStore("sales");
    productStore.clear();
    saleStore.clear();
    for (const product of productsMap.values()) productStore.put(product);
    for (const sale of salesMap.values()) saleStore.put(sale);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("同期データを端末に保存できませんでした。"));
  });
  database.close();
  await refreshState();
}

async function syncDrive() {
  if (state.syncPromise) return state.syncPromise;
  state.syncing = true;
  state.syncError = "";
  updateSyncStatus(Number($("#pendingStatus").textContent.match(/\d+/)?.[0] || 0));
  state.syncPromise = performDriveSync();
  try {
    await state.syncPromise;
    state.syncError = "";
  } catch (error) {
    state.syncError = error.message || "同期に失敗しました。";
    throw error;
  } finally {
    state.syncing = false;
    state.syncPromise = null;
    updateSyncStatus((await readAll("operations")).length);
  }
}

async function syncPendingIfAvailable() {
  if (!navigator.onLine || !state.accessToken) return;
  try {
    await syncDrive();
  } catch (error) {
    showToast(`端末内には保存済みです。Drive同期に失敗しました: ${error.message}`, true);
  }
}

async function connectAndSync() {
  const clientId = $("#clientId").value.trim();
  if (!clientId) throw new Error("Google Drive設定にOAuthクライアントIDを入力してください。");
  if (!clientId.endsWith(".apps.googleusercontent.com")) {
    throw new Error("OAuthクライアントIDの形式を確認してください。");
  }
  await requestDriveToken(clientId);
  await syncDrive();
  showToast("Google Driveと同期しました。");
}

async function confirmPurchase() {
  const items = [...state.cart.entries()].map(([id, quantity]) => {
    const product = state.products.find((entry) => entry.id === id && entry.active);
    return product ? {
      productId: product.id,
      name: product.name,
      quantity,
      unitPrice: product.price,
    } : null;
  }).filter(Boolean);
  if (items.length === 0) {
    showToast("購入する商品を選択してください。", true);
    return;
  }
  const sale = {
    id: makeId(),
    createdAt: new Date().toISOString(),
    items,
    total: items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0),
    memo: $("#purchaseMemo").value.trim(),
  };
  if (!Number.isSafeInteger(sale.total)) {
    showToast("合計金額が上限を超えています。数量を確認してください。", true);
    return;
  }
  await saveSale(sale);
  state.cart.clear();
  $("#purchaseMemo").value = "";
  await refreshState();
  showPage("register");
  showToast("購入情報を端末に記録しました。");
  await syncPendingIfAvailable();
}

async function saveProductFromForm(event) {
  event.preventDefault();
  const id = $("#productId").value || makeId();
  const existing = state.products.find((product) => product.id === id);
  const name = $("#productName").value.trim();
  const price = Number($("#productPrice").value);
  if (!name || !Number.isSafeInteger(price) || price < 0) {
    showToast("商品名と0円以上の整数価格を入力してください。", true);
    return;
  }
  const product = {
    id,
    name,
    price,
    active: existing?.active ?? true,
    updatedAt: new Date().toISOString(),
  };
  await saveProduct(product);
  $("#productDialog").close();
  await refreshState();
  showToast("商品を端末に保存しました。");
  await syncPendingIfAvailable();
}

document.addEventListener("click", async (event) => {
  const tab = event.target.closest(".tab");
  if (tab) {
    if (navigator.onLine && state.accessToken) {
      try {
        await syncDrive();
      } catch (error) {
        showToast(`Driveの最新状態を読み込めませんでした。${error.message}`, true);
      }
    }
    showPage(tab.dataset.page);
    return;
  }
  const actionButton = event.target.closest("[data-action]");
  if (!actionButton) return;
  const { action, id } = actionButton.dataset;
  try {
    if (action === "add-to-cart") {
      state.cart.set(id, (state.cart.get(id) || 0) + 1);
      renderCartBar();
    } else if (action === "increase") {
      state.cart.set(id, (state.cart.get(id) || 0) + 1);
      renderCheckout();
      renderCartBar();
    } else if (action === "decrease") {
      const quantity = (state.cart.get(id) || 0) - 1;
      if (quantity <= 0) state.cart.delete(id);
      else state.cart.set(id, quantity);
      renderCheckout();
      renderCartBar();
    } else if (action === "remove-from-cart") {
      state.cart.delete(id);
      renderCheckout();
      renderCartBar();
    } else if (action === "edit-product") {
      openProductDialog(state.products.find((product) => product.id === id));
    } else if (action === "delete-sale") {
      if (window.confirm("この購入ログを削除しますか？削除後は売上集計に含まれません。")) {
        await deleteSale(id);
        await refreshState();
        showToast("購入ログを端末から削除しました。");
        await syncPendingIfAvailable();
      }
    }
  } catch (error) {
    showToast(error.message || "操作に失敗しました。", true);
  }
});

$("#goCheckout").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  if (navigator.onLine && state.accessToken) {
    try {
      await syncDrive();
    } catch (error) {
      showToast(`最新データを取得できませんでした。端末内に記録して続行します。${error.message}`, true);
    }
  }
  showPage("checkout");
  renderCheckout();
  button.disabled = false;
});

$("#backToRegister").addEventListener("click", () => showPage("register"));
$("#confirmPurchase").addEventListener("click", async () => {
  try {
    await confirmPurchase();
  } catch (error) {
    showToast(error.message || "購入情報を保存できませんでした。", true);
  }
});

$("#addProduct").addEventListener("click", () => openProductDialog());
$("#productForm").addEventListener("submit", async (event) => {
  try {
    await saveProductFromForm(event);
  } catch (error) {
    showToast(error.message || "商品を保存できませんでした。", true);
  }
});

$("#cancelProduct").addEventListener("click", () => $("#productDialog").close());
$("#deactivateProduct").addEventListener("click", async (event) => {
  const product = state.products.find((item) => item.id === event.currentTarget.dataset.id);
  if (!product) return;
  try {
    await saveProduct({ ...product, active: false, updatedAt: new Date().toISOString() });
    $("#productDialog").close();
    await refreshState();
    showToast("商品を販売停止にしました。");
    await syncPendingIfAvailable();
  } catch (error) {
    showToast(error.message || "商品を更新できませんでした。", true);
  }
});

$("#saveClientId").addEventListener("click", async () => {
  const clientId = $("#clientId").value.trim();
  if (!clientId.endsWith(".apps.googleusercontent.com")) {
    showToast("有効なOAuthクライアントIDを入力してください。", true);
    return;
  }
  try {
    await saveSetting("clientId", clientId);
    showToast("OAuthクライアントIDをこの端末に保存しました。");
  } catch (error) {
    showToast(error.message || "設定を保存できませんでした。", true);
  }
});

$("#syncButton").addEventListener("click", async () => {
  $("#syncButton").disabled = true;
  try {
    await connectAndSync();
  } catch (error) {
    showToast(error.message || "Drive同期に失敗しました。", true);
  } finally {
    $("#syncButton").disabled = false;
  }
});

window.addEventListener("online", async () => {
  if (!state.accessToken) return;
  try {
    await syncDrive();
    showToast("通信復旧後のDrive同期が完了しました。");
  } catch (error) {
    showToast(error.message || "通信復旧後の同期に失敗しました。", true);
  }
});

document.addEventListener("visibilitychange", async () => {
  if (!document.hidden && state.accessToken) {
    try {
      await syncDrive();
    } catch (error) {
      showToast(error.message || "Driveの最新状態を読み込めませんでした。", true);
    }
  }
});

async function initialize() {
  try {
    const clientId = await readSetting("clientId");
    if (clientId) $("#clientId").value = clientId;
    await refreshState();
    if ("serviceWorker" in navigator && location.protocol !== "file:") {
      navigator.serviceWorker.register("./service-worker.js").catch((error) => {
        showToast(`オフライン用ファイルの登録に失敗しました: ${error.message}`, true);
      });
    }
  } catch (error) {
    showToast(error.message || "アプリを初期化できませんでした。", true);
  }
}

initialize();
