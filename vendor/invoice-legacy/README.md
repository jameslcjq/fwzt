# 发票模块（原样内嵌）

这六个文件是线上授权服务（`/opt/stcw-license-server/dist`）里发票同步模块的**逐字节副本**，来自私有仓库 `sqfw`（授权服务）。
哈希见 `SHA256SUMS`（`sha256sum -c SHA256SUMS`），与 2026-11-15 的生产哈希一致。**不要手改**；其中部分文件含 CRLF，`.gitattributes` 已关闭换行转换。

服务中台把它当作一个整体挂进进程（`src/server/invoices/embed.ts`），这样手机小程序和桌面软件的协议保持逐项兼容。
它使用独立的 SQLite 文件（表名 `fpgl_*`，由模块自己创建），不与平台库混在一起。以后用 `fin_*` 表重写时再替换，见待统一决定清单 D-36。
