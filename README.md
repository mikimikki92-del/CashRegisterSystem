# 即売会レジ

iPhoneでの利用を優先した、オフライン対応のWebアプリです。商品・購入ログは端末内のIndexedDBに保存し、Google Driveへ接続すると商品CSVと売上CSVを同期します。

## 実装構成

- HTML/CSS/JavaScriptによる依存パッケージ不要のPWA
- 端末内の永続保存: IndexedDB
- オフライン起動: Service Workerのアプリシェルキャッシュ
- クラウド同期: Google Drive API（OAuth `drive.file` スコープ）

## ローカルで起動

Python 3がある環境でリポジトリのルートから実行します。

```powershell
python -m http.server 8000
```

ブラウザで `http://localhost:8000/app/` を開きます。ローカルはHTTPで利用できますが、本番公開時はPWAとService WorkerのためHTTPSが必要です。

## Google Drive連携の初期設定

1. Google Cloudプロジェクトを用意し、Google Drive APIを有効にします。
2. OAuth同意画面を設定し、ウェブアプリ用OAuthクライアントIDを作成します。
3. ローカル開発では `http://localhost:8000` を承認済みJavaScript生成元に追加します。本番運用時は公開URLの生成元も登録します。
4. 各端末の「Google Drive設定」に同じOAuthクライアントIDを入力して保存します。
5. 各端末で同じGoogleアカウントを認可します。商品CSVと売上CSVはアプリがGoogle Drive上に作成します。

このアプリはOAuthの `drive.file` スコープを使用し、Googleのクライアントシークレットは使用・保存しません。OAuthクライアントIDは公開情報ですが、Google Cloud側の承認済み生成元を適切に制限してください。

## 同期運用

- オンライン時は購入確定前にDriveの最新CSVを読み込み、端末の未同期操作を適用してCSVを更新します。
- Google Driveへ接続中は、商品変更・購入確定・ログ削除の後に同期します。同期に失敗したデータは端末内に保持します。
- 端末間の書き込みは一度に1台だけにします。未同期データがある間は別端末で記録を始めないでください。
- 購入情報には一意なIDを付け、通信失敗後の再送で二重計上しないようにします。
- オフライン時も購入ログは端末内に保存されます。同期完了は画面上部の状態表示で確認してください。

## 確認事項

- Google Driveへの実際の接続にはOAuthクライアントIDとGoogleアカウントが必要です。
- iPhoneのPWAは、アプリを閉じた状態でのバックグラウンド同期を前提にしません。再起動後や認可トークンの期限切れ後は、画面上部のDriveボタンから再認可・同期してください。
- 実会場で利用する前に、同じGoogleアカウントを使った複数端末間の同期と、オフライン復旧を確認してください。
