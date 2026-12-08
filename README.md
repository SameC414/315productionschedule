# 【非公式】315 PRODUCTION SCHEDULE

アイドルマスター SideM のライブ・イベント・物販受注・CD/BD発売・配信スケジュールを一覧管理し、見落としを防ぐ非公式スケジュールツールです。

## ファイル構成

- `index.html` — Google Sites カスタム埋め込み / GitHub Pages 用の単一 HTML アプリ
- `events.json` — 公開スケジュールデータ（`addedAt` / `source` を含む JSON）
- `scripts/fetch_schedule.mjs` — 公式サイトから新着予定を抽出して `events.json` を更新する Node.js スクリプト
- `.github/workflows/update-schedule.yml` — 毎日 JST 3:00（UTC 18:00）に自動実行される GitHub Actions ワークフロー

---

## GitHub Actions + JSON 導入手順

### 1. GitHub リポジトリ作成 & Push
このフォルダ一式を GitHub リポジトリ（Public 推奨）に Push します。

### 2. GitHub Pages を有効化（`events.json` 配信）
1. リポジトリの **Settings → Pages** を開く
2. **Build and deployment** の Source を `Deploy from a branch`、Branch を `main` / `/ (root)` にして保存
3. 数分後に `https://<ユーザー名>.github.io/<リポジトリ名>/events.json` で JSON が取得できることを確認

### 3. `index.html` に配信 URL を設定して Google Sites へ埋め込み
1. `index.html` 内の `REMOTE_EVENTS_JSON_URL` を手順 2 の URL に書き換えます：
   ```js
   const REMOTE_EVENTS_JSON_URL = 'https://<ユーザー名>.github.io/<リポジトリ名>/events.json';
   ```
   （※ GitHub Pages 上で直接 `index.html` を開く場合は `'./events.json'` のままで動作します）
2. Google Sites の編集画面で全画面カスタム埋め込みを開き、`index.html` の内容を貼り付けて公開します。

### 4. 自動取得用の API キー設定（GitHub Secrets）
公式ニュース本文から新規イベントの日程・カテゴリを自動抽出するために Gemini API キーを設定します。

1. リポジトリの **Settings → Secrets and variables → Actions** を開く
2. **New repository secret** から `GEMINI_API_KEY` を登録
3. （任意）GitHub Actions では JS 動的描画ページ取得のため Playwright が標準で有効です（無効化したい場合のみ **Variables** タブに `USE_PLAYWRIGHT` = `false`、使用モデルを変えたい場合は `GEMINI_MODEL` を追加）
4. （任意）取得元 URL を変更・追加したい場合は、**Variables** タブに `SCHEDULE_SOURCES`（カンマ区切り URL）を追加

### 5. 動作テスト
1. リポジトリの **Actions → Update 315 Production Schedule** を開く
2. **Run workflow** をクリックして手動実行し、`events.json` が更新・コミットされることを確認します。
3. 以降は毎日 **3:00 (JST)** に自動チェックが実行され、新着があれば `events.json` に `addedAt` / `source: "auto"` 付きで追記され、画面最下部の「最新追加イベントログ」に `NEW` バッジ付きで自動反映されます。
