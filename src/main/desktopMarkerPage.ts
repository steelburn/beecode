/**
 * The page the desktop AI marker draws: the ring that says "the agent is acting here", and one
 * glyph per action kind so the *shape* says what it is about to do.
 *
 * The glyphs are the same six the browser's AI cursor draws (see browser/agentScript.ts) and
 * for the same reason: an arrow to travel, the same arrow in another colour to click, that arrow
 * again with a dotted trail to drag, an I-beam to type, a mouse to scroll and a keycap to press
 * a key. Every one of them is a cursor you already recognise, drawn in the accent of the action
 * it announces. Accent colour alone was not enough — a red ring and a purple ring are the same
 * ring at a glance — and a shape you have never seen before explains nothing at all, so the shape
 * stays the one the system uses.
 *
 * Plain strings with no Electron import, so a test can assert on the markup.
 */

/** The accent each kind is drawn in — the same hexes as the browser cursor. */
export const MARKER_ACCENTS: Record<string, string> = {
  move: '#4c8dff',
  click: '#ff4d6d',
  type: '#22d3a6',
  scroll: '#ffb020',
  key: '#a78bfa',
  drag: '#a3e635',
};

/** The glyphs the page carries; anything else falls back to the click glyph. */
export const MARKER_KINDS = Object.keys(MARKER_ACCENTS);

export const MARKER_PAGE = `<!doctype html><meta charset="utf-8"><style>
  html,body{margin:0;width:100%;height:100%;background:transparent;overflow:hidden;
    font:600 12px/1.35 "Segoe UI",Roboto,sans-serif;pointer-events:none;user-select:none}
  #root{position:absolute;left:50%;top:50%;width:0;height:0;--accent:#ff4d6d}
  .ring{position:absolute;left:-30px;top:-30px;width:60px;height:60px;border-radius:50%;
    border:3px solid var(--accent);box-shadow:0 0 16px var(--accent),0 0 3px rgba(0,0,0,.8);opacity:.95}
  .pulse{position:absolute;left:-30px;top:-30px;width:60px;height:60px;border-radius:50%;
    border:3px solid var(--accent);animation:pulse 900ms ease-out infinite}
  @keyframes pulse{0%{opacity:.85;transform:scale(.55)}100%{opacity:0;transform:scale(1.45)}}
  /* One glyph per action, anchored on the point the action hits: the arrow's tip (all three
     arrows — a click is the default pointer in the click accent, and a drag is the same pointer
     with a dotted trail behind it), the middle of the I-beam, the wheel, the keycap's spacebar. */
  .glyph{position:absolute;display:none;filter:drop-shadow(0 2px 6px rgba(0,0,0,.6))}
  #root[data-kind="move"] .glyph[data-k="move"],
  #root[data-kind="click"] .glyph[data-k="click"],
  #root[data-kind="type"] .glyph[data-k="type"],
  #root[data-kind="scroll"] .glyph[data-k="scroll"],
  #root[data-kind="key"] .glyph[data-k="key"],
  #root[data-kind="drag"] .glyph[data-k="drag"]{display:block}
  .label{position:absolute;left:0;top:44px;transform:translateX(-50%);white-space:nowrap;
    max-width:140px;overflow:hidden;text-overflow:ellipsis;color:#fff;background:rgba(11,14,22,.96);
    border:1px solid var(--accent);border-left:4px solid var(--accent);border-radius:7px;
    padding:3px 8px;box-shadow:0 6px 18px rgba(0,0,0,.55)}
  .label.off{display:none}
</style>
<div id="root" data-kind="click">
  <div class="pulse"></div>
  <div class="ring"></div>
  <svg class="glyph" data-k="move" style="left:0;top:0" width="20" height="26" viewBox="0 0 20 26" xmlns="http://www.w3.org/2000/svg">
    <path d="M2 1.5 L2 20 L6.6 15.6 L9.6 23.4 L12.6 22.2 L9.7 14.7 L16 14.2 Z" fill="#4c8dff" stroke="#1b1f2a" stroke-width="1.6" stroke-linejoin="round"/></svg>
  <svg class="glyph" data-k="click" style="left:0;top:0" width="20" height="26" viewBox="0 0 20 26" xmlns="http://www.w3.org/2000/svg">
    <path d="M2 1.5 L2 20 L6.6 15.6 L9.6 23.4 L12.6 22.2 L9.7 14.7 L16 14.2 Z" fill="#ff4d6d" stroke="#1b1f2a" stroke-width="1.6" stroke-linejoin="round"/></svg>
  <svg class="glyph" data-k="type" style="left:-7px;top:-12px" width="14" height="24" viewBox="0 0 14 24" xmlns="http://www.w3.org/2000/svg">
    <path d="M3 3h8M3 21h8M7 3v18" stroke="#0b0f18" stroke-width="4.6" stroke-linecap="round"/>
    <path d="M3 3h8M3 21h8M7 3v18" stroke="#22d3a6" stroke-width="2.2" stroke-linecap="round"/></svg>
  <svg class="glyph" data-k="scroll" style="left:-10px;top:-13px" width="20" height="26" viewBox="0 0 20 26" xmlns="http://www.w3.org/2000/svg">
    <rect x="4" y="3" width="12" height="20" rx="6" fill="none" stroke="#0b0f18" stroke-width="4.6"/>
    <rect x="4" y="3" width="12" height="20" rx="6" fill="none" stroke="#ffb020" stroke-width="2.2"/>
    <path d="M10 7v4" stroke="#0b0f18" stroke-width="4" stroke-linecap="round"/>
    <path d="M10 7v4" stroke="#ffb020" stroke-width="2" stroke-linecap="round"/></svg>
  <svg class="glyph" data-k="key" style="left:-15px;top:-12px" width="30" height="24" viewBox="0 0 30 24" xmlns="http://www.w3.org/2000/svg">
    <rect x="3" y="3" width="24" height="18" rx="5" fill="#0b0f18" stroke="#0b0f18" stroke-width="2"/>
    <rect x="3" y="3" width="24" height="18" rx="5" fill="rgba(16,12,32,.94)" stroke="#a78bfa" stroke-width="2"/>
    <path d="M20 8v6h-8m0 0l3.2-3.2M12 14l3.2 3.2" fill="none" stroke="#a78bfa" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>
  <svg class="glyph" data-k="drag" style="left:0;top:0" width="34" height="28" viewBox="0 0 34 28" xmlns="http://www.w3.org/2000/svg">
    <path d="M2 1.5 L2 20 L6.6 15.6 L9.6 23.4 L12.6 22.2 L9.7 14.7 L16 14.2 Z" fill="#a3e635" stroke="#1b1f2a" stroke-width="1.6" stroke-linejoin="round"/>
    <circle cx="22.4" cy="9.4" r="2.3" fill="#a3e635" stroke="#1b1f2a" stroke-width=".8" opacity=".9"/>
    <circle cx="27" cy="13.2" r="1.7" fill="#a3e635" stroke="#1b1f2a" stroke-width=".8" opacity=".7"/>
    <circle cx="30.4" cy="16.6" r="1.2" fill="#a3e635" stroke="#1b1f2a" stroke-width=".7" opacity=".5"/></svg>
  <div class="label off" id="label"></div>
</div>
<script>
  window.setMarker = function (kind, label) {
    var root = document.getElementById('root');
    var accents = ${JSON.stringify(MARKER_ACCENTS)};
    var k = accents[kind] ? kind : 'click';
    root.dataset.kind = k;
    root.style.setProperty('--accent', accents[k]);
    var el = document.getElementById('label');
    el.textContent = label || '';
    el.className = label ? 'label' : 'label off';
  };
</script>`;
