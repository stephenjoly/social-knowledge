/* Reprocess video mock-up. All content is synthetic; nothing calls a server. */
(() => {
const $ = (sel, root = document) => root.querySelector(sel);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const P = {
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  ext: '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  sparkles: '<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  loader: '<path d="M21 12a9 9 0 1 1-6.219-8.56"/>',
  ok: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  right: '<path d="m9 18 6-6-6-6"/>',
};
const I = (name, cls = '') => `<svg class="i ${cls}" viewBox="0 0 24 24" aria-hidden="true">${P[name]}</svg>`;

const CAPTURE = {
  creator: 'Workbench Fixtures', handle: '@workbench.fixtures', kind: 'Instagram reel', length: '0:48',
  saved: 'saved Nov 28', filed: 'DIY & making / 3D printing',
  caption: 'Six prints that finally fixed my desk 🧰 Which number would you print first? Files in bio.',
  transcript: `[0:00] Okay, six prints that fixed my desk.
[0:04] Number one, cable clips. They just snap onto the edge, no screws.
[0:10] Two, a headphone hook that sticks under the desk.
[0:17] Three, a pen cup with a slot for your phone.
[0:24] Four, a little drawer that slides on printed rails.
[0:31] The hook holds about two kilos, by the way.
[0:33] Five, a monitor riser, three parts that lock together.
[0:41] Six, a cable tray for the back edge.
[0:45] Files are linked in my bio.`,
};
const BEFORE = {
  title: 'Desk organizer prints',
  bottom: 'A maker shows several 3D-printed accessories for tidying a desk. Useful if you want ideas for small printable organizers.',
  claims: [],
  takeaways: ['Shows several printed desk accessories.', 'The prints appear to be mounted without tools.', 'The creator says the files are linked in their bio.'],
  actions: ['Look for the print files through the creator’s bio link.'],
  evidence: [[4, 'Accessories are shown on a desk', 'transcript']],
  topics: ['3D printing', 'Desk setup'],
};
const AFTER = {
  title: 'Six printable desk organizers, numbered 1–6',
  bottom: 'The reel walks through six numbered desk accessories, each shown printed and mounted: cable clips, a headphone hook, a pen cup, an under-desk drawer, a monitor riser and a cable tray. Useful as a print list when tidying a desk setup.',
  claims: ['The headphone hook holds about 2 kg using adhesive pads alone.'],
  takeaways: [
    '<b>1 · Cable clips</b> snap onto the desk edge without screws.',
    '<b>2 · Headphone hook</b> mounts under the desk with adhesive pads.',
    '<b>3 · Pen cup</b> has a front slot that holds a phone upright.',
    '<b>4 · Under-desk drawer</b> slides on two printed rails.',
    '<b>5 · Monitor riser</b> prints in three interlocking parts.',
    '<b>6 · Cable tray</b> fixes under the back edge of the desk.',
  ],
  actions: ['Find the print files through the creator’s bio link; the reel doesn’t name a model site.', 'Check the hook’s 2 kg claim before hanging anything heavy.'],
  evidence: [[4, 'Section 1 shows clips pressed onto a desk edge', 'frame'], [12, 'Section 2 shows the hook under the desk', 'frame'], [31, 'Creator states the hook load', 'transcript', 'holds about two kilos'], [35, 'Section 5 shows three riser parts locking together', 'frame']],
  topics: ['3D printing', 'Desk setup', 'Cable management', 'Home office'],
};
const PHASES = ['Queued', 'Selecting frames', 'Reviewing video', 'Updating note'];
const PHASE_HELP = [
  'Waiting for the background worker.',
  'Sampling the saved video and keeping distinct frames.',
  'Your AI provider is reviewing the frames with the existing transcript.',
  'Writing the new title, note and frames.',
];
/* Videos up to 120 s are sampled at 2 frames/s: 48 s gives 96 samples, 0.5 s apart. */
const SAMPLED = 96;
const RETAINED = new Set([0, 7, 9, 16, 23, 25, 33, 34, 41, 48, 53, 62, 65, 70, 81, 82, 89, 95]);
const sampleTime = i => `0:${String(Math.floor(i / 2)).padStart(2, '0')}${i % 2 ? '.5' : ''}`;

const PRESETS = [
  ['Entry', [['entry', 'Capture · Reprocess entry point', {}], ['legacy-frames', 'Frames tab · legacy empty state', { tab: 'frames' }], ['confirm', 'Confirm / cancel', { dialog: 'confirm' }]]],
  ['In progress', PHASES.map((label, phase) => [['queued', 'selecting', 'reviewing', 'updating'][phase], `In progress · ${label}`, { run: { n: 1, phase, status: 'running' }, logOpen: phase === 2 }])],
  ['Outcome', [['success', 'Success · View frames', { updated: true, banner: 'success', history: [{ n: 1, ok: true }] }], ['failure', 'Failure · Try again', { run: { n: 1, phase: 2, status: 'failed' } }]]],
  ['Blocked', [['no-video', 'Saved video missing', { video: false, dialog: 'no-video' }], ['no-ai', 'AI setup missing', { ai: false, dialog: 'no-ai' }]]],
];
const presetById = Object.fromEntries(PRESETS.flatMap(([, items]) => items.map(([id, , p]) => [id, p])));
const DEFAULTS = { open: true, tab: 'note', frameView: 'retained', updated: false, video: true, ai: true, run: null, banner: null, dialog: null, logOpen: false, history: [], opener: 'reprocess' };

let S = {};
let timer = null;
const layer = $('#layer'), dlg = $('#dlg'), app = $('#app'), dialogRoot = $('#dialog-root'), select = $('#review-state');

select.innerHTML = PRESETS.map(([group, items]) => `<optgroup label="${group}">${items.map(([id, label]) => `<option value="${id}">${label}</option>`).join('')}</optgroup>`).join('');

function applyPreset(id) {
  clearInterval(timer);
  S = structuredClone({ ...DEFAULTS, ...(presetById[id] || {}) });
  select.value = id;
  document.body.dataset.state = id;
  const url = new URL(location.href);
  url.searchParams.set('state', id);
  history.replaceState(null, '', url);
  render();
}

function announce(msg) { const live = $('#live'); live.textContent = ''; setTimeout(() => { live.textContent = msg; }, 40); }
let toastTimer;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 2600); }

/* ---------- Rendering ---------- */
const note = () => (S.updated ? AFTER : BEFORE);
const running = () => S.run?.status === 'running';

/* Synthetic clock: run n starts two minutes after run n − 1; step k is 9 s later. */
function stamp(n, k) {
  const s = 4 + k * 9 + (n - 1) * 120;
  return `14:${30 + Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function logLines() {
  const r = S.run || (S.banner === 'success' ? { n: S.history.at(-1)?.n ?? 1, phase: 4, status: 'done' } : null);
  const lines = S.history.filter(h => h.n !== r?.n).map(h => ['run', stamp(h.n, 6), h.ok
    ? `Reprocess run ${h.n} finished · title, note and frames updated`
    : `Reprocess run ${h.n} failed at Reviewing video after 3 attempts · previous note kept`]);
  if (!r) return lines;
  const p = r.phase, t = k => stamp(r.n, k);
  lines.push(['run', t(0), `Reprocess run ${r.n} started · saved video, current AI settings`]);
  lines.push(['', t(0), 'Queued']);
  if (p >= 1) lines.push(['', t(1), 'Selecting frames · sampling saved video at 2 frames/s']);
  if (p >= 2) {
    lines.push(['', t(2), `Selecting frames · ${SAMPLED} sampled, ${RETAINED.size} retained`]);
    lines.push(['', t(2), 'Reviewing video · reusing existing transcript (no new transcription)']);
    lines.push(['', t(3), 'Reviewing video · batch 1 of 2 reviewed']);
    lines.push(['retry', t(4), 'Reviewing video · batch 2, attempt 1 of 3 timed out · retrying']);
  }
  if (r.status === 'failed') {
    lines.push(['retry', t(5), 'Reviewing video · batch 2, attempt 2 of 3 timed out · retrying']);
    lines.push(['err', t(6), 'Reviewing video · batch 2, attempt 3 of 3 timed out']);
    lines.push(['err', t(6), `Reprocess run ${r.n} failed · previous title, note and frames kept`]);
  }
  if (p >= 3) {
    lines.push(['', t(5), 'Reviewing video · batch 2 reviewed on attempt 2']);
    lines.push(['', t(5), 'Updating note · publishing title, note and 18 frames']);
  }
  if (p >= 4) lines.push(['run', t(6), `Reprocess run ${r.n} finished · note updated`]);
  return lines;
}

function logBlock() {
  const lines = logLines();
  return `<details class="rp-log" data-k="log" ${S.logOpen ? 'open' : ''}>
    <summary data-k="log-sum">${I('right')}${S.logOpen ? 'Hide' : 'Show'} activity log</summary>
    <ol aria-label="Reprocess activity log">${lines.map(([cls, time, text]) => `<li class="${cls}"><time>${time}</time><span>${esc(text)}</span></li>`).join('')}</ol>
  </details>`;
}

function statusPanel() {
  if (running()) {
    const p = S.run.phase;
    return `<section class="rp" id="rp-panel" data-status="running" tabindex="-1" aria-labelledby="rp-panel-title">
      <div class="rp-top">${I('loader', 'spin')}<div class="rp-text">
        <b id="rp-panel-title">Reprocessing video · ${PHASES[p]}</b>
        <p>${PHASE_HELP[p]} Your current note stays readable until the new version is ready, and you can close this note while it runs.</p>
      </div></div>
      <ol class="rp-steps" aria-label="Reprocess steps">${PHASES.map((label, i) => `<li class="${i < p ? 'done' : i === p ? 'now' : ''}"${i === p ? ' aria-current="step"' : ''}>${label}<span class="sr-only">${i < p ? ', done' : i === p ? ', in progress' : ', not started'}</span></li>`).join('')}</ol>
      ${logBlock()}
    </section>`;
  }
  if (S.run?.status === 'failed') {
    return `<section class="rp is-warn" id="rp-panel" data-status="failed" tabindex="-1" aria-labelledby="rp-panel-title">
      <div class="rp-top">${I('alert')}<div class="rp-text">
        <b id="rp-panel-title">Reprocessing didn’t finish</b>
        <p>Reviewing video stopped after 3 attempts because the AI provider timed out. Your previous title, note and frames are unchanged.</p>
      </div></div>
      <ol class="rp-steps" aria-label="Reprocess steps">${PHASES.map((label, i) => `<li class="${i < 2 ? 'done' : i === 2 ? 'fail' : ''}">${label}<span class="sr-only">${i < 2 ? ', done' : i === 2 ? ', failed' : ', not started'}</span></li>`).join('')}</ol>
      <div class="rp-actions"><button type="button" class="ui-btn ui-btn-default" data-k="retry" data-act="retry">${I('refresh')}Try again</button></div>
      ${logBlock()}
    </section>`;
  }
  if (S.banner === 'success') {
    return `<section class="rp is-ok" id="rp-panel" data-status="success" tabindex="-1" aria-labelledby="rp-panel-title">
      <div class="rp-top">${I('ok')}<div class="rp-text">
        <b id="rp-panel-title">Video reprocessed</b>
        <p>The title, note and frames now reflect your current AI settings. The transcript, original video and your manual filing are unchanged.</p>
      </div><button type="button" class="nv-iconbtn rp-x" data-k="dismiss" data-act="dismiss" aria-label="Dismiss">${I('x')}</button></div>
      <div class="rp-actions"><button type="button" class="ui-btn ui-btn-default" data-k="view-frames" data-act="view-frames">View frames</button></div>
      ${logBlock()}
    </section>`;
  }
  return '';
}

function trigger() {
  if (running()) return `<button type="button" class="ui-btn ui-btn-default rp-trigger" id="rp-trigger" data-k="reprocess" data-act="reprocess" aria-disabled="true" aria-label="Reprocessing video" title="Reprocessing video">${I('loader', 'spin')}<span>Reprocessing…</span></button>`;
  return `<button type="button" class="ui-btn ui-btn-default rp-trigger" id="rp-trigger" data-k="reprocess" data-act="reprocess" aria-label="Reprocess video" title="Reprocess video">${I('refresh')}<span>Reprocess video</span></button>`;
}

function framesPane() {
  if (!S.updated) {
    const action = running()
      ? '<p class="cf-help">Reprocessing is in progress. New frames appear here when it finishes.</p>'
      : `<button type="button" class="ui-btn ui-btn-default" data-k="reprocess-frames" data-act="reprocess">${I('refresh')}Reprocess video</button>`;
    return `<div class="cf-state" data-testid="frames-state" data-frames-reason="not_recorded">
      <h2>Frame history not recorded</h2>
      <p>This capture was saved before Social Knowledge kept a record of which video frames were sampled and retained. Earlier decisions can’t be reconstructed, and the capture won’t be reanalysed automatically.</p>
      <p>Reprocess the video to sample new frames with current settings.</p>
      ${action}
    </div>`;
  }
  const all = S.frameView === 'all';
  const cards = Array.from({ length: SAMPLED }, (_, i) => i).filter(i => all || RETAINED.has(i)).map(i => {
    const kept = RETAINED.has(i), time = sampleTime(i), section = Math.min(6, Math.floor(i / 16) + 1);
    return `<li><button type="button" class="cf-card${kept ? '' : ' is-skipped'}" data-k="frame-${i}" data-act="frame" aria-label="Frame at ${time}, ${kept ? 'Retained' : 'Skipped: similar'}">
      <span class="cf-thumb" style="--h:${100 + section * 34}" aria-hidden="true">${section}</span>
      <small>${time} · ${kept ? 'Retained' : 'Skipped'}</small></button></li>`;
  }).join('');
  return `<div class="cf">
    <div><p class="cf-counts"><b>${RETAINED.size}</b> retained of <b>${SAMPLED}</b> sampled frames</p>
    <p class="cf-help">Visual analysis reviewed all 18 retained frames.</p></div>
    <div class="cf-filters" role="group" aria-label="Frames shown">
      <button type="button" data-k="fv-retained" data-act="fv" data-v="retained" aria-pressed="${!all}">Retained <small>18</small></button>
      <button type="button" data-k="fv-all" data-act="fv" data-v="all" aria-pressed="${all}">All sampled <small>${SAMPLED}</small></button>
    </div>
    <ul class="cf-grid">${cards}</ul>
  </div>`;
}

function renderModal() {
  const n = note();
  const media = S.video
    ? `<div class="nv-frame"><button type="button" class="nv-poster" data-k="play" data-act="play" aria-label="Play video"><img src="assets/poster.svg" alt="" /><span class="nv-play">${I('play')}</span><span class="nv-len">${CAPTURE.length}</span></button></div>`
    : `<div class="nv-frame is-missing"><img src="assets/poster.svg" alt="Saved video thumbnail" /></div>`;
  const tabs = [['note', 'Note'], ['transcript', 'Transcript'], ['details', 'Details', n.topics.length + 2], ['frames', 'Frames']];
  dlg.innerHTML = `
    <div class="nv-bar"><span class="nv-ctx">From <b>Inbox</b></span>
      <button type="button" class="nv-iconbtn" data-k="close" data-act="close" aria-label="Close note">${I('x')}</button></div>
    <section class="nv-media" aria-label="Original post">
      <div class="nv-stage">${media}</div>
      <div class="nv-src"><div class="nv-who"><span class="avatar" aria-hidden="true">W</span><div><b>${CAPTURE.creator}</b><small>${CAPTURE.handle} · ${CAPTURE.kind}</small></div></div>
        <p class="nv-cap" title="Original caption">${esc(CAPTURE.caption)}</p>
        <a class="ui-btn ui-btn-default" href="#original" data-k="original" data-act="original" aria-label="Open original post on Instagram">Open original ${I('ext')}</a></div>
      ${S.video ? '' : '<p class="nv-note">Saved video unavailable. Use Open original to watch on Instagram.</p>'}
      <div class="nv-foot"><kbd>Esc</kbd> to close · <kbd>←</kbd><kbd>→</kbd> captures</div>
    </section>
    <header class="nv-head">
      <div class="nv-title-row"><h1 id="capture-note-title">${esc(n.title)}</h1>
        <div class="nv-title-actions">${trigger()}<button type="button" class="ui-btn ui-btn-default nv-copy-trigger" data-k="copy" data-act="copy" aria-label="Copy" title="Copy">${I('copy')}</button></div></div>
      <div class="nv-meta"><span>${CAPTURE.handle}</span><span class="dot">${CAPTURE.kind}</span><span class="dot">${CAPTURE.length}</span><span class="dot">${CAPTURE.saved}</span>
        ${S.updated ? '<span class="dot">reprocessed today at 14:33</span>' : ''}
        <span class="dot"><button type="button" class="nv-filed" data-k="filed" data-act="filed" aria-label="Filed by you in ${CAPTURE.filed}. Move">${I('folder')}${CAPTURE.filed}</button></span></div>
    </header>
    <div class="rp-slot">${statusPanel()}</div>
    <div class="nv-tabs"><div role="tablist" aria-label="Note sections">${tabs.map(([id, label, count]) => `<button type="button" role="tab" id="tab-${id}" data-k="tab-${id}" data-act="tab" data-tab="${id}" aria-controls="pane-${id}" aria-selected="${S.tab === id}" tabindex="${S.tab === id ? 0 : -1}">${label}${count ? `<small>${count}</small>` : ''}</button>`).join('')}</div>
      <a class="ui-btn ui-btn-default ask" href="#ask" data-k="ask" data-act="ask" aria-label="Ask about this capture">${I('sparkles')}<span>Ask about this</span></a></div>
    <div class="nv-body">
      <div class="nv-pane" role="tabpanel" id="pane-note" aria-labelledby="tab-note" tabindex="0" ${S.tab === 'note' ? '' : 'hidden'}>
        <section class="nv-sec"><h2>Bottom line</h2><p class="nv-prose">${esc(n.bottom)}</p></section>
        ${n.claims.length ? `<details class="nv-claims"><summary data-k="claims">${I('alert')}<span>${n.claims.length} claim to verify</span>${I('down', 'chev')}</summary><ul>${n.claims.map(c => `<li>${esc(c)}</li>`).join('')}</ul></details>` : ''}
        <section class="nv-sec"><h2>Key takeaways</h2><ul class="nv-takeaways">${n.takeaways.map(t => `<li>${t}</li>`).join('')}</ul></section>
        <section class="nv-sec"><h2>Actions &amp; recommendations</h2><ul class="nv-actions">${n.actions.map(a => `<li><span class="note-marker" aria-hidden="true"></span><span>${esc(a)}</span></li>`).join('')}</ul></section>
        <section class="nv-sec"><h2>Evidence</h2><ul class="nv-evidence">${n.evidence.map(([s, claim, src, quote], i) => `<li>${S.video ? `<button type="button" class="ts" data-k="ts-${i}" data-act="play" aria-label="Play from 0:${String(s).padStart(2, '0')}">0:${String(s).padStart(2, '0')}</button>` : `<span class="ts">0:${String(s).padStart(2, '0')}</span>`}<span>${esc(claim)} <em>(${src})</em>${quote ? ` — “${esc(quote)}”` : ''}</span></li>`).join('')}</ul></section>
      </div>
      <div class="nv-pane" role="tabpanel" id="pane-transcript" aria-labelledby="tab-transcript" tabindex="0" ${S.tab === 'transcript' ? '' : 'hidden'}><p class="note-preserve">${esc(CAPTURE.transcript)}</p></div>
      <div class="nv-pane" role="tabpanel" id="pane-details" aria-labelledby="tab-details" tabindex="0" ${S.tab === 'details' ? '' : 'hidden'}>
        <dl class="nv-dl">
          <div><dt>Filed in</dt><dd>${CAPTURE.filed} · filed by you</dd></div>
          <div><dt>Topics</dt><dd>${n.topics.map(t => `<span class="chip">${t}</span>`).join('')}</dd></div>
          <div><dt>Source</dt><dd>instagram.com/reel/SYNTHETIC-DEMO</dd></div>
          <div><dt>Creator</dt><dd>${CAPTURE.handle}</dd></div>
          <div><dt>Saved</dt><dd>${CAPTURE.saved}</dd></div>
          <div><dt>Language</dt><dd>English</dd></div>
        </dl>
      </div>
      <div class="nv-pane" role="tabpanel" id="pane-frames" aria-labelledby="tab-frames" tabindex="0" ${S.tab === 'frames' ? '' : 'hidden'}>${framesPane()}</div>
    </div>`;
}

function renderDialog() {
  const d = S.dialog;
  if (!d) { dialogRoot.innerHTML = ''; return; }
  const body = {
    confirm: `<h2 id="rp-dlg-title">Reprocess this video?</h2>
      <p>Social Knowledge will analyze the saved video again with your current AI settings and replace what it generated for this capture.</p>
      <div class="rp-effects">
        <div><h3>Updates</h3><ul class="up"><li>${I('refresh')}Title</li><li>${I('refresh')}Note, topics and evidence</li><li>${I('refresh')}Frames</li></ul></div>
        <div><h3>Stays the same</h3><ul><li>${I('check')}Original video and link</li><li>${I('check')}Transcript (reused as is)</li><li>${I('check')}Your manual filing</li></ul></div>
      </div>
      <p class="rp-cost">${I('info')}<span>Uses your configured AI provider, so normal provider usage applies. Your current note stays available until the new one is ready.</span></p>
      <div class="note-dialog-actions"><button type="button" class="ui-btn ui-btn-default" data-k="d-cancel" data-act="d-cancel" data-autofocus>Cancel</button><button type="button" class="ui-btn ui-btn-primary" data-k="d-start" data-act="d-start">Reprocess video</button></div>`,
    'no-video': `<h2 id="rp-dlg-title">Saved video unavailable</h2>
      <p>Reprocessing works from the video saved in your archive, and this capture’s copy is missing. Social Knowledge won’t download it again on its own.</p>
      <p>Your note is unchanged. You can still watch the post on Instagram.</p>
      <div class="note-dialog-actions"><button type="button" class="ui-btn ui-btn-default" data-k="d-cancel" data-act="d-cancel" data-autofocus>Close</button><a class="ui-btn ui-btn-primary" href="#original" data-k="d-original" data-act="original">Open original ${I('ext')}</a></div>`,
    'no-ai': `<h2 id="rp-dlg-title">Set up AI to reprocess</h2>
      <p>Reprocessing reviews the video with an AI provider, and none is set up for this account yet. Add one in AI &amp; models, then reprocess this capture.</p>
      <p>Nothing has been changed.</p>
      <div class="note-dialog-actions"><button type="button" class="ui-btn ui-btn-default" data-k="d-cancel" data-act="d-cancel" data-autofocus>Cancel</button><button type="button" class="ui-btn ui-btn-primary" data-k="d-settings" data-act="settings">Open AI &amp; models</button></div>`,
  }[d];
  dialogRoot.innerHTML = `<div class="note-dialog-scrim" data-act="d-scrim"><section class="note-dialog" id="rp-dialog" data-dialog="${d}" role="${d === 'confirm' ? 'alertdialog' : 'dialog'}" aria-modal="true" aria-labelledby="rp-dlg-title" tabindex="-1">${body}</section></div>`;
}

function render() {
  const active = document.activeElement;
  const key = active?.dataset?.k;
  const body = $('.nv-body', dlg), logList = $('.rp-log ol', dlg);
  const scroll = { body: body?.scrollTop ?? 0, dlg: dlg.scrollTop, log: logList?.scrollTop ?? null };
  const hadDialog = !!dialogRoot.firstChild;

  layer.hidden = !S.open;
  app.inert = S.open;
  if (S.open) { renderModal(); dlg.inert = !!S.dialog; } else dlg.innerHTML = '';
  renderDialog();

  $('#inbox-title').textContent = note().title;
  $('#inbox-meta').textContent = running() ? 'Reprocessing… · Instagram reel' : S.run?.status === 'failed' ? 'Reprocessing didn’t finish · Instagram reel' : `${CAPTURE.handle} · Instagram reel · ${CAPTURE.length}`;

  if (S.open) {
    const b = $('.nv-body', dlg); if (b) b.scrollTop = scroll.body;
    dlg.scrollTop = scroll.dlg;
    const l = $('.rp-log ol', dlg); if (l) l.scrollTop = scroll.log ?? l.scrollHeight;
  }
  if (S.dialog && !hadDialog) $('[data-autofocus]', dialogRoot)?.focus();
  else if (key && active !== select) $(`[data-k="${key}"]`)?.focus({ preventScroll: true });
}

/* ---------- Flow ---------- */
function startRun() {
  clearInterval(timer);
  const n = (S.run?.n ?? S.history.at(-1)?.n ?? 0) + 1;
  if (S.run?.status === 'failed') S.history.push({ n: S.run.n, ok: false });
  S.run = { n, phase: 0, status: 'running' };
  S.banner = null;
  S.dialog = null;
  document.body.dataset.state = 'flow';
  render();
  $('#rp-panel')?.focus();
  announce('Reprocessing started. Queued.');
  timer = setInterval(() => {
    if (S.run.phase < 3) {
      S.run.phase += 1;
      render();
      announce(`Reprocessing: ${PHASES[S.run.phase]}.`);
      return;
    }
    clearInterval(timer);
    S.history.push({ n: S.run.n, ok: true });
    S.run = null;
    S.updated = true;
    S.banner = 'success';
    render();
    announce('Video reprocessed. Title, note and frames were updated.');
  }, 2600);
}

function openDialog(kind, opener) {
  S.dialog = kind;
  S.opener = opener || 'reprocess';
  render();
}
function closeDialog() {
  S.dialog = null;
  render();
  ($(`[data-k="${S.opener}"]`) || $('#rp-trigger'))?.focus();
}
function reprocess(opener) {
  if (running()) return $('#rp-panel')?.focus();
  if (!S.video) return openDialog('no-video', opener);
  if (!S.ai) return openDialog('no-ai', opener);
  openDialog('confirm', opener);
}
function selectTab(tab, focus) {
  S.tab = tab;
  render();
  const b = $('.nv-body', dlg); if (b) b.scrollTop = 0;
  if (matchMedia('(max-width: 760px)').matches) {
    const tabs = $('.nv-tabs', dlg);
    if (dlg.scrollTop > tabs.offsetTop - 52) dlg.scrollTop = tabs.offsetTop - 52;
  }
  if (focus) $(`#tab-${tab}`)?.focus();
}
function closeModal() {
  S.open = false;
  S.dialog = null;
  render();
  $('#inbox-row').focus();
}

document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (act === 'd-scrim' && e.target !== el) return;
  if (el.tagName === 'A') e.preventDefault();
  switch (act) {
    case 'reprocess': return reprocess(el.dataset.k);
    case 'd-cancel': case 'd-scrim': return closeDialog();
    case 'd-start': return startRun();
    case 'retry': return startRun();
    case 'dismiss': S.banner = null; render(); return $('#rp-trigger').focus();
    case 'view-frames': return selectTab('frames', true);
    case 'tab': return selectTab(el.dataset.tab);
    case 'fv': S.frameView = el.dataset.v; return render();
    case 'close': return closeModal();
    case 'play': return toast('Prototype: plays the saved video, unchanged from today');
    case 'frame': return toast('Prototype: opens the existing enlarged frame viewer');
    case 'copy': return toast('Prototype: existing Copy menu, unchanged');
    case 'filed': return toast('Prototype: existing Move dialog, unchanged');
    case 'ask': return toast('Prototype: starts Ask with this capture attached');
    case 'original': return toast('Prototype: opens the original post in a new tab');
    case 'settings': return toast('Prototype: opens Settings › AI & models');
  }
});
layer.addEventListener('mousedown', e => { if (e.target === layer && !S.dialog) closeModal(); });
$('#inbox-row').addEventListener('click', () => { S.open = true; render(); $('[data-k="close"]').focus(); });
dlg.addEventListener('toggle', e => {
  if (e.target.matches('.rp-log')) {
    S.logOpen = e.target.open;
    const sum = $('summary', e.target);
    sum.lastChild.textContent = `${S.logOpen ? 'Hide' : 'Show'} activity log`;
    if (S.logOpen) { const l = $('ol', e.target); l.scrollTop = l.scrollHeight; }
  }
}, true);
dlg.addEventListener('keydown', e => {
  if (!e.target.matches('[role="tab"]')) return;
  const ids = ['note', 'transcript', 'details', 'frames'];
  const i = ids.indexOf(S.tab);
  const next = { ArrowRight: (i + 1) % 4, ArrowLeft: (i + 3) % 4, Home: 0, End: 3 }[e.key];
  if (next === undefined) return;
  e.preventDefault();
  selectTab(ids[next], true);
});
document.addEventListener('keydown', e => {
  if (e.target === select) return;
  if (e.key === 'Escape') {
    if (S.dialog) { e.preventDefault(); return closeDialog(); }
    if (S.open) { e.preventDefault(); return closeModal(); }
  }
  if (e.key !== 'Tab' || !S.open) return;
  const root = S.dialog ? $('#rp-dialog') : dlg;
  const items = [...root.querySelectorAll('button, a[href], summary, [tabindex="0"]')].filter(el => el.tabIndex >= 0 && !el.closest('[hidden]') && el.offsetParent !== null);
  if (!items.length) return;
  const first = items[0], last = items.at(-1);
  if (!root.contains(document.activeElement)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
  else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});
select.addEventListener('change', () => applyPreset(select.value));

const initial = new URLSearchParams(location.search).get('state');
applyPreset(presetById[initial] ? initial : 'entry');
})();
