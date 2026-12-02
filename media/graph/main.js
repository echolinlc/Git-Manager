// media/graph/main.js — 提交历史图渲染（SVG DAG 泳道 + 行展开详情 + 文件 diff 懒加载）
/* global acquireVsCodeApi */
const vscode = acquireVsCodeApi();
const ROW_H = 28;
const LANE_W = 18;
const WIDTH = 900;
let state = { commits: [], headSha: '', repoName: '', repos: [], currentRepo: '' };
const expanded = new Set();

window.addEventListener('message', (e) => {
  const m = e.data;
  if (m.type === 'data') {
    state = m;
    expanded.clear();
    render();
  }
  if (m.type === 'files') {
    renderFiles(m.sha, m.files);
  }
});

function laneX(lane) { return 20 + lane * LANE_W; }
function rowY(i) { return 20 + i * ROW_H; }

function esc(s) {
  const d = document.createElement('div');
  d.textContent = s ?? '';
  return d.innerHTML;
}

function render() {
  const { commits, headSha, repoName, repos, currentRepo } = state;
  const maxLane = Math.max(...commits.map((c) => c.lane), 0);
  const height = commits.length * ROW_H + 40;
  const indexBySha = new Map(commits.map((c, i) => [c.sha, i]));
  // 泳道连线：每个提交到其 parent 画贝塞尔曲线
  const svg = [];
  for (let i = 0; i < commits.length; i++) {
    const c = commits[i];
    for (const p of c.parents) {
      const pi = indexBySha.get(p);
      if (pi === undefined) continue;
      const x1 = laneX(c.lane), y1 = rowY(i);
      const x2 = laneX(commits[pi].lane), y2 = rowY(pi);
      svg.push(`<path d="M${x1},${y1} C${x1},${(y1 + y2) / 2} ${x2},${(y1 + y2) / 2} ${x2},${y2}" stroke="var(--vscode-charts-blue)" fill="none" stroke-width="1.5"/>`);
    }
  }
  // 提交行
  const rows = commits.map((c, i) => {
    const isHead = c.sha === headSha;
    const y = rowY(i);
    const dotColor = isHead ? 'var(--vscode-charts-green)' : 'var(--vscode-charts-blue)';
    const decoBadges = (c.decorations || []).map((d) =>
      `<tspan class="badge" data-deco="${esc(d)}"> [${esc(d)}]</tspan>`).join('');
    const subInfo = (c.submodules || []).map((s) =>
      `<tspan class="sub" data-sub-path="${esc(s.path)}" data-sub-to="${esc(s.toSha)}"> ⤷${esc(s.path)}</tspan>`).join('');
    return `<g class="row" data-sha="${c.sha}" data-i="${i}">
      <circle cx="${laneX(c.lane)}" cy="${y}" r="5" fill="${dotColor}"/>
      <rect x="0" y="${y - ROW_H / 2}" width="100%" height="${ROW_H}" fill="transparent"/>
      <text x="${laneX(maxLane + 1)}" y="${y + 4}" class="subject">${esc(c.subject)}${decoBadges}${subInfo}</text>
      <text x="${WIDTH - 160}" y="${y + 4}" class="meta">${esc(c.author)} · ${esc(c.date.slice(0, 10))}</text>
    </g>`;
  }).join('');
  // 顶部：仓库切换 + HEAD + 切换提交入口
  const repoOptions = repos.map((r) =>
    `<option value="${esc(r)}"${r === currentRepo ? ' selected' : ''}>${esc(r.split(/[\\/]/).pop())}</option>`).join('');
  document.getElementById('repoBar').innerHTML =
    `<select id="repoSel">${repoOptions}</select>` +
    `<b>${esc(repoName)}</b> <span class="meta">HEAD: ${esc(headSha.slice(0, 7))}</span>` +
    ` <button id="switchCommit">切换到此提交并同步子模块</button>`;
  document.getElementById('graph').innerHTML =
    `<svg width="100%" height="${height}" style="font-family:var(--vscode-font-family)">${svg.join('')}${rows}</svg>`;
  bindRowEvents();
  document.getElementById('repoSel').addEventListener('change', (ev) => {
    vscode.postMessage({ type: 'switchRepo', repo: ev.target.value });
  });
  document.getElementById('switchCommit').addEventListener('click', () => {
    const first = expanded.values().next().value;
    if (first) vscode.postMessage({ type: 'switchTo', sha: first });
  });
}

function bindRowEvents() {
  document.querySelectorAll('.row').forEach((el) => {
    el.addEventListener('click', (ev) => {
      const sha = el.dataset.sha;
      // 点击子模块指针标注：打开指针详情相关 diff（暂仅展开详情）
      if (expanded.has(sha)) { expanded.delete(sha); collapseDetail(sha); return; }
      expanded.add(sha);
      vscode.postMessage({ type: 'loadFiles', sha });
      highlightRow(el);
      void ev;
    });
  });
  document.querySelectorAll('.sub').forEach((el) => {
    el.addEventListener('click', (ev) => {
      ev.stopPropagation();
      vscode.postMessage({
        type: 'openFileDiffCommit',
        sha: el.closest('.row').dataset.sha,
        path: el.dataset.subPath,
      });
    });
  });
}

function renderFiles(sha, files) {
  let div = document.getElementById(`detail-${sha}`);
  if (!div) {
    const row = document.querySelector(`.row[data-sha="${sha}"]`);
    if (!row) return;
    div = document.createElement('div');
    div.id = `detail-${sha}`;
    div.className = 'detail';
    row.after(div);
  }
  div.innerHTML = `<div class="files">${files.map((f) =>
    `<div class="file" data-state="${esc(f.state)}" data-path="${esc(f.path)}"><span class="st">${esc(f.state)}</span> ${esc(f.path)}</div>`).join('')}</div>`;
  div.querySelectorAll('.file').forEach((el) => {
    el.addEventListener('click', () => {
      vscode.postMessage({ type: 'openFileDiff', sha, path: el.dataset.path, state: el.dataset.state });
    });
  });
}

function collapseDetail(sha) {
  document.getElementById(`detail-${sha}`)?.remove();
}

function highlightRow(el) {
  document.querySelectorAll('.row').forEach((r) => (r.style.background = 'transparent'));
  el.style.background = 'var(--vscode-list-hoverBackground)';
}
