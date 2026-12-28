/* 用 CDP 驱动真实 Electron 窗口：点按钮、截图、收集控制台错误。
   仅用于自检，不参与打包。 */
const fs = require('fs');

const PORT = process.argv[2] || 9222;
const OUT = process.argv[3] || 'shot.png';
const EVAL = process.argv[4] || '';

async function main() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = list.find(t => t.type === 'page');
  if (!page) throw new Error('没有找到页面目标');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const errors = [];

  ws.addEventListener('message', ev => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    if (msg.method === 'Runtime.exceptionThrown') errors.push('EXC: ' + (msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text));
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push('CONSOLE: ' + msg.params.args.map(a => a.value || a.description).join(' '));
    }
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') errors.push('LOG: ' + msg.params.entry.text);
  });

  const send = (method, params) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params: params || {} })); });
  await new Promise(r => ws.addEventListener('open', r));

  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');

  let evalValue;
  if (EVAL) {
    const r = await send('Runtime.evaluate', { expression: EVAL, awaitPromise: true, returnByValue: true });
    if (r.result && r.result.exceptionDetails) errors.push('EVAL: ' + JSON.stringify(r.result.exceptionDetails.text));
    evalValue = r.result && r.result.result && r.result.result.value;
  }
  await new Promise(r => setTimeout(r, 900));

  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
  console.log(JSON.stringify({ ok: true, out: OUT, value: evalValue, errors }, null, 2));
  ws.close();
}
main().catch(e => { console.error('CDP 失败:', e.message); process.exit(1); });
