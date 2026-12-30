import { normalizeServers, runBenchmark } from "./measure.js";

const startBtn = document.getElementById("startBtn");
const copyBtn = document.getElementById("copyBtn");
const statusEl = document.getElementById("status");
const tableWrap = document.getElementById("tableWrap");
const resultTable = document.getElementById("resultTable");

const METRICS = [
  ["状态", (r) => (r.ok ? "成功" : "失败")],
  ["唤醒时间 (ms)", (r) => fmt(r.wakeMs)],
  ["连接时间 (ms)", (r) => fmt(r.connectMs)],
  ["Ping 中位数 (ms)", (r) => fmt(r.pingMedianMs)],
  ["Ping P95 (ms)", (r) => fmt(r.pingP95Ms)],
  ["队伍广播中位数 (ms)", (r) => fmt(r.broadcastMedianMs)],
  ["队伍广播 P95 (ms)", (r) => fmt(r.broadcastP95Ms)],
  ["丢包", (r) => String(r.drops ?? 0)],
  ["断线", (r) => String(r.disconnects ?? 0)],
  ["失败", (r) => String(r.failures ?? 0)],
  ["队伍校验", (r) => (r.teamsOk ? "2×5" : "未通过")],
  ["说明", (r) => r.error || "—"],
];

let lastResults = [];
let running = false;

function fmt(v) {
  return v == null || Number.isNaN(v) ? "—" : String(v);
}

function configuredServers() {
  return normalizeServers(window.SPEEDTEST_SERVERS || []);
}

function setStatus(text) {
  statusEl.textContent = text;
}

function renderTable(results) {
  const thead = resultTable.querySelector("thead");
  const tbody = resultTable.querySelector("tbody");
  thead.innerHTML = "";
  tbody.innerHTML = "";

  const headRow = document.createElement("tr");
  headRow.appendChild(document.createElement("th")).textContent = "指标";
  for (const r of results) {
    const th = document.createElement("th");
    th.textContent = r.name;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);

  for (const [label, getter] of METRICS) {
    const tr = document.createElement("tr");
    const th = document.createElement("th");
    th.textContent = label;
    tr.appendChild(th);
    for (const r of results) {
      const td = document.createElement("td");
      td.textContent = getter(r);
      if (label === "状态") td.className = r.ok ? "ok" : "bad";
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }

  tableWrap.hidden = results.length === 0;
  copyBtn.hidden = results.length === 0;
}

function resultsText(results) {
  const names = results.map((r) => r.name);
  const lines = [["指标", ...names].join("\t")];
  for (const [label, getter] of METRICS) {
    lines.push([label, ...results.map(getter)].join("\t"));
  }
  return lines.join("\n");
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fallback below */
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.top = "0";
  ta.style.left = "0";
  ta.style.width = "1px";
  ta.style.height = "1px";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  if (!ok) {
    window.prompt("请长按复制以下结果", text);
  }
  return ok;
}

async function startTest() {
  if (running) return;
  const servers = configuredServers();
  if (!servers.length) {
    setStatus("请先在 config.js 中填写服务器地址。");
    return;
  }

  running = true;
  startBtn.disabled = true;
  copyBtn.disabled = true;
  lastResults = [];
  renderTable([]);
  setStatus("准备开始…");

  try {
    const { results } = await runBenchmark(servers, {
      onServerStart(server) {
        setStatus(`正在测试 ${server.name} …`);
      },
      onServerDone(result) {
        lastResults = lastResults.concat(result);
        renderTable(lastResults);
        setStatus(result.ok ? `${result.name} 完成` : `${result.name} 失败，继续下一个`);
      },
    });
    lastResults = results;
    renderTable(results);
    const failed = results.filter((r) => !r.ok).length;
    setStatus(failed ? `全部完成，${failed} 台失败` : "全部完成");
  } catch (err) {
    setStatus("测试中断：" + (err instanceof Error ? err.message : String(err)));
  } finally {
    running = false;
    startBtn.disabled = false;
    copyBtn.disabled = lastResults.length === 0;
  }
}

startBtn.addEventListener("click", startTest);
copyBtn.addEventListener("click", async () => {
  if (!lastResults.length) return;
  const ok = await copyText(resultsText(lastResults));
  setStatus(ok ? "结果已复制" : "请手动复制结果");
});

if (!configuredServers().length) {
  setStatus("当前未配置服务器地址。填写 public/config.js 后即可测试。");
}
