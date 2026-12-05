const DB_NAME = "event-register";
const DB_VERSION = 1;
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

async function saveSale(sale) {
  const database = await openDatabase();
  await new Promise((resolve, reject) => {
    const transaction = database.transaction("sales", "readwrite");
    transaction.objectStore("sales").put(sale);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("購入情報を保存できませんでした。"));
  });
  database.close();
}

async function deleteSale(saleId) {
  const database = await openDatabase();
  await new Promise((resolve, reject) => {
    const transaction = database.transaction("sales", "readwrite");
    transaction.objectStore("sales").delete(saleId);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error("購入ログを削除できませんでした。"));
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

function toCsv(headers, rows) {
  return `\uFEFF${[headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

function parseItemCsv(text) {
  const rows = text.replace(/^\uFEFF/, "").trim().split(/\r?\n/).filter(Boolean);
  if (rows.length < 2) return [];
  return rows.slice(1).map((line) => {
    const columns = line.split(",").map((value) => value.trim());
    const [itemNumber, name, priceText, imagePath] = columns;
    const price = Number(priceText);
    if (!name || !Number.isSafeInteger(price) || price < 0) return null;
    return {
      id: `item-${itemNumber}`,
      name,
      price,
      imagePath: imagePath || "",
      active: true,
      updatedAt: new Date().toISOString(),
    };
  }).filter(Boolean);
}

async function seedProductsFromCsv() {
  try {
    const response = await fetch("../items.csv");
    if (!response.ok) return;
    const products = parseItemCsv(await response.text());
    if (products.length === 0) return;
    const database = await openDatabase();
    await new Promise((resolve, reject) => {
      const transaction = database.transaction("products", "readwrite");
      const store = transaction.objectStore("products");
      store.clear();
      for (const product of products) store.put(product);
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error || new Error("商品サンプルを保存できませんでした。"));
    });
    database.close();
  } catch (error) {
    console.warn(error);
  }
}

function itemImageUrl(imagePath) {
  if (!imagePath) return "";
  return new URL(`../${imagePath}`, location.href).href;
}

function salesCsv(sales) {
  const rows = [];
  const sortedSales = [...sales.values()].sort((a, b) => (
    a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  ));
  for (const [index, sale] of sortedSales.entries()) {
    for (const item of sale.items) {
      rows.push([
        String(index + 1).padStart(5, "0"),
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

function downloadCsv(filename, content) {
  const blob = new Blob([content], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

async function refreshState() {
  [state.products, state.sales] = await Promise.all([readAll("products"), readAll("sales")]);
  state.products.sort((a, b) => a.name.localeCompare(b.name, "ja"));
  state.sales.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  render();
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
    ? activeProducts.map((product) => {
      const quantity = state.cart.get(product.id) || 0;
      return `
        <button class="product-card" type="button" data-action="add-to-cart" data-id="${escapeHtml(product.id)}">
          ${product.imagePath ? `<img class="product-image" src="${escapeHtml(itemImageUrl(product.imagePath))}" alt="${escapeHtml(product.name)}">` : ""}
          <div class="product-card-heading">
            <strong>${escapeHtml(product.name)}</strong>
            ${quantity > 0 ? `<span class="product-quantity">${quantity}点</span>` : ""}
          </div>
          <span>${yen.format(product.price)}</span>
        </button>`;
    }).join("")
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
  updateChangeAmount();
}

function updateChangeAmount() {
  const receivedAmount = $("#receivedAmount").value.trim();
  const label = $("#changeLabel");
  const amount = $("#changeAmount");
  if (!receivedAmount) {
    label.textContent = "おつり";
    amount.textContent = "—";
    return;
  }
  const received = Number(receivedAmount);
  if (!Number.isSafeInteger(received) || received < 0) {
    label.textContent = "入力金額を確認";
    amount.textContent = "—";
    return;
  }
  const difference = received - cartTotal();
  label.textContent = difference < 0 ? "不足額" : "おつり";
  amount.textContent = yen.format(Math.abs(difference));
}

function renderProductManager() {
  $("#manageProducts").innerHTML = state.products.length
    ? state.products.map((product) => `
        <div class="product-row">
          <div class="product-row-info">
            <strong>${escapeHtml(product.name)}</strong>
            <span>${yen.format(product.price)}${product.active ? "" : " ・販売停止中"}</span>
          </div>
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
  if (name === "register") renderProducts();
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
}

document.addEventListener("click", async (event) => {
  const tab = event.target.closest(".tab");
  if (tab) {
    showPage(tab.dataset.page);
    return;
  }
  const actionButton = event.target.closest("[data-action]");
  if (!actionButton) return;
  const { action, id } = actionButton.dataset;
  try {
    if (action === "add-to-cart") {
      state.cart.set(id, (state.cart.get(id) || 0) + 1);
      renderProducts();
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
    } else if (action === "delete-sale") {
      if (window.confirm("この購入ログを削除しますか？削除後は売上集計に含まれません。")) {
        await deleteSale(id);
        await refreshState();
        showToast("購入ログを端末から削除しました。");
      }
    }
  } catch (error) {
    showToast(error.message || "操作に失敗しました。", true);
  }
});

$("#goCheckout").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  $("#receivedAmount").value = "";
  showPage("checkout");
  renderCheckout();
  button.disabled = false;
});

$("#receivedAmount").addEventListener("input", updateChangeAmount);
$("#backToRegister").addEventListener("click", () => showPage("register"));
$("#confirmPurchase").addEventListener("click", async () => {
  try {
    await confirmPurchase();
  } catch (error) {
    showToast(error.message || "購入情報を保存できませんでした。", true);
  }
});

$("#exportSales").addEventListener("click", () => {
  const sales = new Map(state.sales.map((sale) => [sale.id, sale]));
  downloadCsv("event-register-sales.csv", salesCsv(sales));
  showToast("購入ログCSVをダウンロードしました。");
});

async function initialize() {
  try {
    await refreshState();
    await seedProductsFromCsv();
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
