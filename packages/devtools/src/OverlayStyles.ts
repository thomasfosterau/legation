/** The overlay iframe's stylesheet. Its theme follows `prefers-color-scheme`. */
export const styles = `
:root {
  color-scheme: light dark;
  --bg: light-dark(#ffffff, #1c1d21);
  --fg: light-dark(#1d1f24, #e7e8ea);
  --muted: light-dark(#5d636d, #9aa0aa);
  --line: light-dark(#e3e5e8, #33363d);
  --hover: light-dark(#f2f4f7, #26282e);
  --accent: light-dark(#3655d4, #8fa5ff);
  --bad: light-dark(#c62f2f, #ff7b7b);
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: transparent; overflow: hidden; }
body { font: 13px/1.4 system-ui, -apple-system, "Segoe UI", sans-serif; color: var(--fg); }
#root { width: max-content; }
button, select, input { font: inherit; color: inherit; }
button { cursor: pointer; border: 1px solid var(--line); background: var(--bg); border-radius: 6px; padding: 3px 8px; }
button:hover { background: var(--hover); }
button:focus-visible, select:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
select, input { border: 1px solid var(--line); background: var(--bg); border-radius: 6px; padding: 3px 6px; }
.launch { display: flex; align-items: center; gap: 6px; padding: 6px; background: var(--bg); border-radius: 10px; }
.launcher { font-weight: 600; }
.alert { background: var(--bad); color: #fff; border-radius: 999px; padding: 0 7px; font-size: 12px; font-weight: 600; }
.panel { width: min(560px, calc(var(--vw, 100vw) - 24px)); height: min(520px, calc(var(--vh, 100vh) - 24px)); display: flex; flex-direction: column; background: var(--bg); border-radius: 10px; }
.panel header { display: flex; align-items: center; gap: 8px; padding: 8px 10px; border-bottom: 1px solid var(--line); }
.panel h2 { font-size: 14px; margin: 0 4px 0 0; }
.panel nav { display: flex; gap: 2px; flex: 1; flex-wrap: wrap; }
.tab { border-color: transparent; }
.tab.current { border-color: var(--line); background: var(--hover); font-weight: 600; }
.body { flex: 1; min-height: 0; overflow: auto; padding: 8px 10px; }
.timeline { display: flex; flex-direction: column; height: 100%; }
.timeline .rows { flex: 1; min-height: 0; overflow: auto; }
.filters { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 6px; }
.filters input { flex: 1; min-width: 100px; }
.rows, .plain { list-style: none; margin: 0; padding: 0; }
.plain li { padding: 3px 0; border-bottom: 1px solid var(--line); }
.row { display: flex; gap: 8px; width: 100%; text-align: left; border: 0; border-radius: 4px; padding: 2px 4px; font-family: var(--mono); font-size: 12px; }
.row.selected { background: var(--hover); outline: 1px solid var(--accent); }
.row.problems .tag { color: var(--bad); }
.seq { color: var(--muted); min-width: 3.5em; }
.tag { font-weight: 600; }
.detail { color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.entry { flex: none; max-height: 50%; overflow: auto; border-top: 1px solid var(--line); margin-top: 8px; padding-top: 6px; }
.entry h3 { font-size: 13px; margin: 0 0 4px; }
.entry p { margin: 2px 0; }
.entry pre { font-family: var(--mono); font-size: 12px; background: var(--hover); padding: 6px; border-radius: 6px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
.chain { margin: 4px 0; padding-left: 1.6em; font-family: var(--mono); font-size: 12px; }
.row-value { padding: 4px 0; border-bottom: 1px solid var(--line); font-family: var(--mono); font-size: 12px; overflow-wrap: anywhere; }
.row-value.focused { background: var(--hover); outline: 1px solid var(--accent); }
.row-value .note { margin: 2px 0 0; font-family: inherit; }
.link { border: 0; padding: 0 2px; color: var(--accent); text-decoration: underline; background: none; }
.note { color: var(--muted); }
.actions { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; }
.danger { border-color: var(--bad); color: var(--bad); }
`;
