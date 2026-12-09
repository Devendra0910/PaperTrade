let manifest = [];
let session = null; // { symbol, company_name, sector, lookback, forward }
let strategies = [];
let backtestDebounceTimer = null;

const HISTORY_KEY = "papertrade_history_v1";
const HISTORY_MAX = 200;

const screenChoose = document.getElementById("screen-choose");
const screenResult = document.getElementById("screen-result");
const screenProfile = document.getElementById("screen-profile");
const strategySelect = document.getElementById("strategy-select");
const strategyDescription = document.getElementById("strategy-description");
const strategyParams = document.getElementById("strategy-params");

const newGameBtn = document.getElementById("new-game-btn");
const playAgainBtn = document.getElementById("play-again-btn");
const runStrategyBtn = document.getElementById("run-strategy-btn");
const profileBtn = document.getElementById("profile-btn");
const profileBackBtn = document.getElementById("profile-back-btn");
const resetStatsBtn = document.getElementById("reset-stats-btn");

let activeScreen = "choose"; // "choose" | "result" — which screen Back returns to from Profile

newGameBtn.addEventListener("click", newGame);
playAgainBtn.addEventListener("click", newGame);
runStrategyBtn.addEventListener("click", runSelectedStrategy);
profileBtn.addEventListener("click", showProfile);
profileBackBtn.addEventListener("click", hideProfile);
resetStatsBtn.addEventListener("click", resetStats);
strategySelect.addEventListener("change", () => {
  renderParamInputs(currentStrategy());
  refreshBacktestStats();
});

function loadHistory() {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function recordRound(reveal) {
  const history = loadHistory();
  history.push({
    ts: Date.now(),
    symbol: reveal.symbol,
    company_name: reveal.company_name,
    strategy_name: reveal.strategy_name,
    pnl_pct: reveal.pnl_pct,
    buy_hold_pnl_pct: reveal.buy_hold_pnl_pct,
    percentile: reveal.percentile,
  });
  localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(-HISTORY_MAX)));
}

function resetStats() {
  if (!confirm("Clear your saved stats and round history? This can't be undone.")) return;
  localStorage.removeItem(HISTORY_KEY);
  renderProfile();
}

function showProfile() {
  screenChoose.hidden = true;
  screenResult.hidden = true;
  screenProfile.hidden = false;
  renderProfile();
}

function hideProfile() {
  screenProfile.hidden = true;
  screenChoose.hidden = activeScreen !== "choose";
  screenResult.hidden = activeScreen !== "result";
}

function renderProfile() {
  const history = loadHistory();
  const games = history.length;

  const scoreEl = document.getElementById("hist-score");
  const gamesEl = document.getElementById("hist-games");
  const returnEl = document.getElementById("hist-avgreturn");
  const winrateEl = document.getElementById("hist-winrate");
  const bestEl = document.getElementById("hist-best");
  const worstEl = document.getElementById("hist-worst");
  const list = document.getElementById("profile-history-list");
  const empty = document.getElementById("profile-empty");

  if (games === 0) {
    scoreEl.textContent = "—";
    gamesEl.textContent = "0";
    returnEl.textContent = "—";
    winrateEl.textContent = "—";
    bestEl.textContent = "—";
    worstEl.textContent = "—";
    list.innerHTML = "";
    empty.hidden = false;
    return;
  }

  const avgPercentile = history.reduce((a, r) => a + r.percentile, 0) / games;
  const avgReturn = history.reduce((a, r) => a + r.pnl_pct, 0) / games;
  const wins = history.filter((r) => r.pnl_pct > r.buy_hold_pnl_pct).length;
  const best = history.reduce((a, r) => (r.pnl_pct > a.pnl_pct ? r : a));
  const worst = history.reduce((a, r) => (r.pnl_pct < a.pnl_pct ? r : a));

  scoreEl.textContent = avgPercentile.toFixed(1);
  gamesEl.textContent = games;
  returnEl.textContent = `${avgReturn >= 0 ? "+" : ""}${avgReturn.toFixed(1)}%`;
  returnEl.className = "value " + (avgReturn >= 0 ? "green" : "red");
  winrateEl.textContent = `${((wins / games) * 100).toFixed(0)}%`;
  bestEl.textContent = `${best.symbol} ${best.pnl_pct >= 0 ? "+" : ""}${best.pnl_pct}%`;
  worstEl.textContent = `${worst.symbol} ${worst.pnl_pct >= 0 ? "+" : ""}${worst.pnl_pct}%`;

  empty.hidden = true;
  list.innerHTML = "";
  history
    .slice()
    .reverse()
    .forEach((r) => {
      const row = document.createElement("div");
      row.className = "leaderboard-row";
      const date = new Date(r.ts).toLocaleDateString();
      row.innerHTML = `
        <span class="lb-name">${r.symbol} · ${r.strategy_name}<span class="history-row-date">${date}</span></span>
        <span class="${r.pnl_pct >= 0 ? "green" : "red"}">${r.pnl_pct >= 0 ? "+" : ""}${r.pnl_pct}%</span>
      `;
      list.appendChild(row);
    });
}

function fmtMoney(v) {
  return "₹" + Number(v).toLocaleString("en-IN", { maximumFractionDigits: 0 });
}

function currentStrategy() {
  return strategies.find((s) => s.key === strategySelect.value);
}

function currentParams() {
  const params = {};
  strategyParams.querySelectorAll("input[data-param]").forEach((input) => {
    params[input.dataset.param] = Number(input.value);
  });
  return params;
}

async function loadManifest() {
  if (manifest.length) return manifest;
  const res = await fetch("data/manifest.json");
  manifest = await res.json();
  return manifest;
}

async function newGame() {
  screenResult.hidden = true;
  screenChoose.hidden = true;
  screenProfile.hidden = true;

  await loadManifest();
  const entry = manifest[Math.floor(Math.random() * manifest.length)];
  const res = await fetch(`data/symbols/${entry.symbol}.json`);
  const data = await res.json();

  const n = data.dates.length;
  const maxStart = n - Engine.MIN_ROWS_REQUIRED;
  const start = Math.floor(Math.random() * (maxStart + 1));

  const rows = [];
  for (let i = start; i < start + Engine.MIN_ROWS_REQUIRED; i++) {
    rows.push({
      date: data.dates[i],
      open: data.open[i],
      high: data.high[i],
      low: data.low[i],
      close: data.close[i],
      volume: data.volume[i],
    });
  }

  session = {
    symbol: entry.symbol,
    company_name: entry.company_name,
    sector: entry.sector,
    lookback: rows.slice(0, Engine.LOOKBACK_DAYS),
    forward: rows.slice(Engine.LOOKBACK_DAYS),
  };

  renderChoose();
}

async function runSelectedStrategy() {
  if (!session) return;
  runStrategyBtn.disabled = true;
  const originalLabel = runStrategyBtn.innerHTML;
  runStrategyBtn.innerHTML = "Running 10,000 comparisons…";
  // Yield one tick so the browser can paint the label before the
  // (synchronous, ~1s) Monte Carlo pass blocks the main thread.
  await new Promise((resolve) => setTimeout(resolve, 0));

  const key = strategySelect.value;
  const params = currentParams();
  const reveal = Engine.runStrategy(session, key, params);

  runStrategyBtn.disabled = false;
  runStrategyBtn.innerHTML = originalLabel;
  recordRound(reveal);
  renderResult(reveal);
}

function renderChoose() {
  activeScreen = "choose";
  screenChoose.hidden = false;
  screenResult.hidden = true;

  document.getElementById("start-cash").textContent = fmtMoney(Engine.STARTING_CASH);
  drawChart(document.getElementById("chart-choose"), session.lookback, [], []);

  strategies = Object.entries(Engine.STRATEGIES).map(([key, v]) => ({
    key,
    name: v.name,
    description: v.description,
    params: v.params,
  }));
  strategySelect.innerHTML = strategies
    .map((s) => `<option value="${s.key}">${s.name}</option>`)
    .join("");

  renderParamInputs(currentStrategy());
  refreshBacktestStats();
}

function renderParamInputs(strategy) {
  strategyDescription.textContent = strategy.description;
  const entries = Object.entries(strategy.params || {});
  strategyParams.innerHTML = entries
    .map(
      ([pkey, p]) => `
      <label class="param-row">
        <span>${p.label}</span>
        <input type="number" data-param="${pkey}" value="${p.default}"
               min="${p.min}" max="${p.max}" step="${p.step}">
      </label>`
    )
    .join("");

  strategyParams.querySelectorAll("input[data-param]").forEach((input) => {
    input.addEventListener("wheel", () => input.blur());
    input.addEventListener("input", refreshBacktestStats);
  });
}

function refreshBacktestStats() {
  clearTimeout(backtestDebounceTimer);
  const key = strategySelect.value;
  const params = currentParams();
  backtestDebounceTimer = setTimeout(() => {
    if (!session) return;
    const r = Engine.previewBacktest(key, session.lookback, params);
    document.getElementById("bt-return").textContent = `${r.pnl_pct >= 0 ? "+" : ""}${r.pnl_pct}%`;
    document.getElementById("bt-return").className = "value " + (r.pnl_pct >= 0 ? "green" : "red");
    document.getElementById("bt-vol").textContent = `${r.volatility_pct}%`;
    document.getElementById("bt-dd").textContent = `${r.max_drawdown_pct}%`;
    document.getElementById("bt-sharpe").textContent = r.sharpe_ratio;
    document.getElementById("bt-trades").textContent = r.trades_count;
    document.getElementById("bt-winrate").textContent = `${r.win_rate_pct}%`;
  }, 150);
}

function renderResult(reveal) {
  activeScreen = "result";
  screenChoose.hidden = true;
  screenResult.hidden = false;

  drawChart(document.getElementById("chart-result"), session.lookback, session.forward, reveal.trades);

  document.getElementById("r-logo").textContent = reveal.symbol.charAt(0);
  document.getElementById("r-symbol").textContent = reveal.symbol;
  document.getElementById("r-company").textContent = reveal.company_name;
  document.getElementById("r-dates").textContent =
    `${reveal.forward_start_date} → ${reveal.forward_end_date}`;
  document.getElementById("r-sector").textContent = reveal.sector || "—";
  document.getElementById("r-strategy").textContent = reveal.strategy_name;

  const banner = document.getElementById("r-pnl-banner");
  const pnlEl = document.getElementById("r-pnl");
  pnlEl.textContent = `${reveal.pnl >= 0 ? "+" : ""}${fmtMoney(reveal.pnl)} (${reveal.pnl_pct}%)`;
  banner.className = "pnl-banner panel " + (reveal.pnl >= 0 ? "positive" : "negative");

  const verdict = document.getElementById("r-verdict");
  if (reveal.pnl_pct > reveal.buy_hold_pnl_pct) {
    verdict.textContent = "You beat buy-and-hold on this one.";
  } else if (reveal.pnl_pct < reveal.buy_hold_pnl_pct) {
    verdict.textContent = "Buy-and-hold would have done better here.";
  } else {
    verdict.textContent = "Dead even with buy-and-hold.";
  }

  document.getElementById("r-percentile").textContent = `${reveal.percentile}th percentile`;
  document.getElementById("r-percentile-fill").style.width = `${reveal.percentile}%`;

  renderLeaderboard(document.getElementById("result-leaderboard"), reveal.all_results, reveal.strategy_key);

  document.getElementById("r-trades").textContent = reveal.trades_count;
  document.getElementById("r-buys").textContent = reveal.buys_count;
  document.getElementById("r-sells").textContent = reveal.sells_count;
  document.getElementById("r-winrate").textContent = `${reveal.win_rate_pct}%`;
}

function renderLeaderboard(container, rows, chosenKey) {
  container.innerHTML = "";
  rows.forEach((r, i) => {
    const row = document.createElement("div");
    row.className = "leaderboard-row" + (r.key === chosenKey ? " chosen" : "");
    const youBadge = r.key === chosenKey ? '<span class="lb-you">YOURS</span>' : "";
    row.innerHTML = `
      <span class="lb-name"><span class="lb-rank">${i + 1}</span> ${r.name} ${youBadge}</span>
      <span class="${r.pnl_pct >= 0 ? "green" : "red"}">${r.pnl_pct >= 0 ? "+" : ""}${r.pnl_pct}%</span>
    `;
    container.appendChild(row);
  });
}

function drawChart(canvas, lookback, forward, trades) {
  const ctx = canvas.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  const displayWidth = canvas.clientWidth;
  const displayHeight = canvas.clientHeight;
  canvas.width = displayWidth * dpr;
  canvas.height = displayHeight * dpr;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, displayWidth, displayHeight);

  const totalDays = lookback.length + (forward.length > 0 ? 252 : 0);
  const combinedCloses = lookback.concat(forward).map((c) => c.close);
  if (combinedCloses.length < 2) return;

  let minV = Math.min(...combinedCloses);
  let maxV = Math.max(...combinedCloses);
  const pad = (maxV - minV) * 0.08 || 1;
  minV -= pad;
  maxV += pad;

  const marginLeft = 54, marginRight = 10, marginTop = 15, marginBottom = 8;
  const plotW = displayWidth - marginLeft - marginRight;
  const plotH = displayHeight - marginTop - marginBottom;

  const denom = Math.max(totalDays - 1, lookback.length - 1, 1);
  const xForIndex = (i) => marginLeft + (i / denom) * plotW;
  const yForValue = (v) => marginTop + (1 - (v - minV) / (maxV - minV)) * plotH;

  ctx.strokeStyle = "rgba(20,30,60,0.07)";
  ctx.lineWidth = 1;
  ctx.font = "11px -apple-system, sans-serif";
  ctx.fillStyle = "rgba(20,30,60,0.45)";
  for (let g = 0; g <= 4; g++) {
    const y = marginTop + (g / 4) * plotH;
    ctx.beginPath();
    ctx.moveTo(marginLeft, y);
    ctx.lineTo(displayWidth - marginRight, y);
    ctx.stroke();
    const val = maxV - (g / 4) * (maxV - minV);
    ctx.fillText(val.toFixed(0), 4, y + 4);
  }

  const todayX = xForIndex(lookback.length - 0.5);
  ctx.save();
  ctx.setLineDash([4, 4]);
  ctx.strokeStyle = "rgba(20,30,60,0.22)";
  ctx.beginPath();
  ctx.moveTo(todayX, marginTop);
  ctx.lineTo(todayX, marginTop + plotH);
  ctx.stroke();
  ctx.restore();

  const pillText = "TODAY";
  ctx.font = "10px -apple-system, sans-serif";
  const pillW = ctx.measureText(pillText).width + 14;
  const pillX = todayX - pillW / 2;
  const pillY = marginTop - 4;
  ctx.fillStyle = "rgba(255,255,255,0.95)";
  ctx.strokeStyle = "rgba(100,120,170,0.3)";
  roundRect(ctx, pillX, pillY, pillW, 18, 9);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = "rgba(23,27,38,0.75)";
  ctx.textAlign = "center";
  ctx.fillText(pillText, todayX, pillY + 13);
  ctx.textAlign = "left";

  ctx.beginPath();
  lookback.forEach((c, i) => {
    const x = xForIndex(i), y = yForValue(c.close);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = "#6b7280";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  if (forward.length > 0) {
    const entry = forward[0].open;
    const last = forward[forward.length - 1].close;
    const up = last >= entry;
    const startIdx = lookback.length - 1;

    ctx.beginPath();
    ctx.moveTo(xForIndex(startIdx), yForValue(lookback[startIdx].close));
    forward.forEach((c, i) => {
      ctx.lineTo(xForIndex(lookback.length + i), yForValue(c.close));
    });
    ctx.strokeStyle = up ? "#16a34a" : "#e4434f";
    ctx.lineWidth = 2.5;
    ctx.stroke();

    const lastX = xForIndex(lookback.length + forward.length - 1);
    const lastY = yForValue(last);
    ctx.beginPath();
    ctx.arc(lastX, lastY, 4, 0, Math.PI * 2);
    ctx.fillStyle = up ? "#16a34a" : "#e4434f";
    ctx.fill();
  }

  trades.forEach((t) => {
    const fIdx = t.day - 1;
    const c = forward[fIdx] || forward[forward.length - 1];
    if (!c) return;
    const x = xForIndex(lookback.length + fIdx);
    const y = yForValue(c.close);
    ctx.beginPath();
    if (t.action === "buy") {
      ctx.moveTo(x - 5, y + 11);
      ctx.lineTo(x + 5, y + 11);
      ctx.lineTo(x, y + 3);
      ctx.fillStyle = "#16a34a";
    } else {
      ctx.moveTo(x - 5, y - 11);
      ctx.lineTo(x + 5, y - 11);
      ctx.lineTo(x, y - 3);
      ctx.fillStyle = "#e4434f";
    }
    ctx.closePath();
    ctx.fill();
  });
}

function roundRect(c, x, y, w, h, r) {
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

newGame();
