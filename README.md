# サブデスク（ブラウザ版） ver.1.23

Museに依存しないサブデスク。ブラウザで動くPWA。公開先は https://kagero251.github.io/subdesk/ （空のアプリのみ公開、原稿データは端末内保存）。

## 入っているもの

- 執筆エディタ（作品・章の作成／削除／切り替え／並び替え、本文編集、自動保存）
- ルビ・傍点ボタン、文字数（記法を除く）
- 改ページと挿絵：本文に `[[改ページ]]` とだけ書いた行は通常ノンブルで改ページ、`[[挿絵:名前]]` の行は全面挿絵ページ（隠しノンブル）になる。コマンドは文字数に数えない
- 白紙ページとPDF分割：本文に `[[白紙]]` とだけ書いた行は完全白紙ページ（隠しノンブル）になる。挿絵欄の「挿入した白紙の前後でPDFを分割」を入れると、章PDF・作品全体PDFとも `[[白紙]]` の前後で分割して複数ファイル（名前＋連番）でダウンロードする。白紙自体は含まれず、ノンブルと目次のページ番号は通し番号のまま。注意書きの後の白紙や `[[改ページ]]` の白紙では分割しない。設定は全データ書き出し／読み込みとDropbox同期に含まれる
- 挿絵は執筆タブの「挿絵」からPNG（600dpi想定）を名前付きで保存し、本文へ挿入できる。画像は全データ書き出し／読み込みとDropbox同期に含まれる（枚数が多いと同期が重くなる）。PDFへは再圧縮で劣化させず埋め込み、塗り足し込み全面に中央配置する。存在しない名前のコマンドはPDF出力時にエラーになる
- 情報タブ：メモ（登場人物／構想／世界観／伏線／小ネタ・雑感）、年表（メモ方式で編集可）、相関（登場人物一覧から双方向に表示、追加は登場人物メモから選択）、章一覧、執筆進捗（作品ごと）
- 章の梗概・状態・章メモ、作品メモ、未分類データの表示・編集
- 注意書きページ、奥付け編集（発行履歴／発行・印刷／連絡先の行追加式、注意書きは定型6件＋成人向け＋自由追加の選択制）
- 端末内保存（IndexedDB）、全データの書き出し／読み込み（単一JSON、スキーマ版付き、検証あり）
- 章・作品全体のTXT出力、縦書きPDF出力（A6／B6判型選択、源暎こぶり明朝全文埋め込み）
- 作品全体PDFには注意書きページ＋白紙＋目次＋本文＋奥付け、隠しノンブル
- オフライン対応（Service Worker、ネットワーク優先）
- Dropboxアプリフォルダ経由の同期（「Dropboxへ書き出し」「Dropboxから読み込み」の手動操作＋保存時の自動アップロード、起動時に新しい方を取り込み、競合時は確認、revision条件付き更新）
- アプリアイコン（icon-180/192/512.png、学習机と万年筆）
- 画面はゴシック体、ライトモード固定、削除ボタンは左（スマホ右手持ち想定）

## まだ入っていないもの

- A5・横書きPDF・ノンブル表示切替は作らない方針
- PDFプレビューは作らない方針（ダウンロードのみ）

## ファイル構成

- `app.js` 画面と操作
- `state.js` データの形とバックアップ検証
- `storage.js` IndexedDBへの保存・読み込み
- `notices.js` 奥付け注意書きの定型文
- `sync.js` Dropbox同期（OAuth2 PKCE）
- `export.js` ダウンロードとフォント読み込み
- `vertical-pdf.js` 縦書き組版とPDF生成
- `sw.js` Service Worker。更新時はキャッシュ名（subdesk-vNN）と `index.html` の `?v=NN` を同時に上げる

## 試し方

PWAとIndexedDBは `https://` か `localhost` で動きます。

- PC：このフォルダで `python3 -m http.server 8765` を実行し、`http://localhost:8765` を開く
- スマホ：HTTPSで配信したURLを開き、ホーム画面に追加する

フォントは源暎こぶり明朝 v6.1a（SIL Open Font License 1.1）。ライセンス文は `fonts/OFLicense.txt`。

## Dropbox同期の安全について

- 接続はDropboxのアプリフォルダ権限のみ。アプリは自分のフォルダ内の `subdesk-data.json` だけを読み書きする。
- アクセストークンとリフレッシュトークンはこの端末のブラウザ内（localStorage）に平文で保存される。第三者スクリプトは読み込まない。端末を共有する場合は使わないこと。
- 不要になったらアプリ内の「接続を切る」でトークンを消し、Dropbox側の連携アプリ一覧からも解除する。漏えいが疑われる場合はDropbox側で連携を解除すればトークンは失効する。
- アプリのリンクを共有しても、共有相手に自分のDropbox接続やデータは渡らない。相手は空のアプリを開き、自分のDropboxに接続する。

## PDF/X-1a書き出しとフォントサブセット化

PDF/X-1aは挿絵欄のチェックボックスでON/OFFできます（既定はOFF、従来どおり）。フォントのサブセット化は常時ONです。

- PDF/X-1a形式で出力（ver.1.17で実プロファイル化、ver.1.18でJapan Color 2001 Uncoatedに置き換え、ver.1.19で本実装、ver.1.21でJapan Color 2001 Coatedに変更、ver.1.22でOutputConditionIdentifierを登録識別子JC200103に修正、ver.1.23でGeneric CMYK Profile前提の変換を追加）: PDF 1.3、GTS_PDFXVersion (PDF/X-1:2001) / GTS_PDFXConformance (PDF/X-1a:2001)、Trapped、/ID、OutputIntent（OutputConditionIdentifierはJC200103、OutputConditionはJapan Color 2001 Coated、DestOutputProfileにJapan Color 2001 Coatedの実ICCプロファイルを無改変で埋め込み）、TrimBox/BleedBox、本文はK100、挿絵PNGはsRGB前提です（PNGに埋め込まれたカラープロファイルは読みません。Adobe RGBなどで書き出したPNGは色が変わることがあるため、sRGBで書き出してください）。変換はsRGB→Lab→プロファイルのB2A1 LUT（相対カラーメトリック）でDeviceCMYKに変換して埋め込み、透過は白背景に合成（SMaskなし、DeviceRGB/DeviceGrayなし）。ただしモノクロ二値・グレースケールの挿絵（全ピクセルR=G=B、グレースケールPNG含む）はプロファイル変換を通さずK版のみ（C=M=Y=0、黒はK100%）に保ちます（ver.1.20）。カラー挿絵は従来どおりプロファイル変換です。「挿絵PNGはGeneric CMYK Profile前提」チェック（既定OFF、ver.1.23）を入れると、Generic CMYK Profileのキャンバスから書き出したPNGとして扱います。PNGにはCMYK値自体は残らずRGB描画になっているため、元のCMYK値の復元はできません。AppleのGeneric CMYK Profileは再配布できないため、それが基づくSWOP（CGATS TR001）条件のU.S. Web Coated (SWOP) v2プロファイル（無改変で同梱、Adobe Color Profile Bundling Agreementに基づく。USWebCoatedSWOP-LICENSE.txt参照）で近似し、sRGB→Lab→SWOP分版（B2A1）→Lab（A2B1）→Japan Color 2001 Coated分版（B2A1）の経路で変換します。近似なので、Generic CMYKでの見え方と完全には一致しません。モノクロ・グレースケール挿絵のK版のみ仕様と通常PDFは変わりません。**挿絵は無劣化ではなくなります**（16bit PNGは8bit化もされます）。プロファイル埋め込みのためPDFは約0.4MB大きくなります。印刷条件はJapan Color 2001 Coated（コート紙、JC200103）です。印刷所ごとに受け付ける出力条件や入稿基準が異なるため、入稿前に印刷所へ確認してください。
- 検証: 生成したPDF/X-1aは、オープンソースの検証ツール proof-pdf（PDF/X-1a:2001のチェック項目を実装）で、本文のみ・挿絵入りの両方とも警告なしで合格することを確認しています。ただしproof-pdfはcallas pdfToolboxやAcrobatプリフライトのような業界標準の検証ではなく、印刷所側の検証で弾かれない保証にはなりません。最終的には入稿先の基準確認が前提です。
- フォントのサブセット化（常時ON）: 使ったグリフだけに源暎こぶり明朝を切り出して埋め込みます（グリフIDは保持、複合グリフの部品も含む）。ToUnicodeは維持されます。PDFが大幅に軽くなります。

### Japan Color 2001 Coated ICCプロファイルのライセンス

`JapanColor2001Coated.icc` は無改変のファイルです。Copyright 2002 Adobe Systems, Inc.。Adobe Color Profile Bundling Agreement（http://www.adobe.com/support/downloads/iccprofiles/icc_eula_mac_dist.html ）により、単体配布・デジタル画像ファイルへの埋め込み・自作アプリケーションへの同梱が、同契約第3条の条件（利用者へのライセンス提示、Adobeに関する保証の否認と責任の排除、Adobeの著作権表示の保持など）を満たす場合に許可されています。プロファイルの改変は禁止で、参照はICCプロファイルの説明文字列（Japan Color 2001 Coated）によります。条件の要約と著作権表示は `JapanColor2001Coated-LICENSE.txt` にあります。このプロファイルはICC Profile Registryにはないため、フォールバック取得はなく、同梱ファイルが唯一の入手元です。
