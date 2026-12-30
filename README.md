# 多人联机测速

用 10 个 WebSocket 客户端组成 2 队各 5 人的房间，测量唤醒、连接、Ping 和队伍广播延迟。

## 本地运行

需要 Node 22。

```bash
npm install
npm start
```

浏览器打开 `http://localhost:3000`。

## GitHub Pages

把本仓库发布为 GitHub Pages。根目录 `index.html` 会相对跳转到 `public/`。页面通过 `public/config.js` 里的地址去连接已部署的测速服务器。

## 命令行

默认测试 `public/config.js` 中已填写的服务器，标准输出只有 JSON：

```bash
node bench.mjs
node bench.mjs https://example.onrender.com
```

## 填写 Railway 地址

编辑 `public/config.js`，把 Railway 的 `url` 改成服务的 HTTPS 根地址，例如：

```js
window.SPEEDTEST_SERVERS = [
  { name: "Railway", url: "https://your-app.up.railway.app" },
  { name: "Render", url: "https://multiplayer-speedtest.onrender.com" }
];
```

空地址会被跳过。也可以填写 `wss://` 地址。
