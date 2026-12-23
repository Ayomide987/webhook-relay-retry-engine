'use strict';
module.exports = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Webhook Relay — Lab Dashboard</title><style>
body{font:15px/1.5 system-ui,sans-serif;margin:0;background:#0b1020;color:#e8ecf8}
header,main{max-width:1100px;margin:auto;padding:20px}h1{margin:0}.sub{color:#9aa7c7}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:18px 0}
.card{background:#141b33;border:1px solid #26315c;border-radius:12px;padding:14px}.big{font-size:28px;font-weight:700}
table{width:100%;border-collapse:collapse;background:#111830;border-radius:12px;overflow:hidden}
td,th{padding:9px 11px;border-bottom:1px solid #26315c;text-align:left;font-size:13px;word-break:break-all}
button{background:#ff7a1a;border:0;border-radius:8px;padding:9px 14px;font-weight:700;cursor:pointer}
input{background:#0b1020;color:#fff;border:1px solid #26315c;border-radius:8px;padding:9px;width:min(420px,90%)}
.badge{padding:2px 8px;border-radius:99px;background:#26315c}.dead{background:#5c1f1f}.succeeded{background:#14532d}
section{margin:26px 0}code{color:#ffb37a}</style></head><body>
<header><h1>Webhook Relay &amp; Retry Engine</h1>
<p class="sub">Portfolio lab by Ayomide Titus Alonge · signed deliveries · backoff + jitter · circuit breaker · dead-letter queue</p>
<p><button onclick="demo()">▶ Demo: register local receiver + send test event</button></p>
<p><input id="url" placeholder="https://example.com/webhooks"> <button onclick="addEp()">Register endpoint</button>
<button onclick="sendEvent()">Send test event</button></p></header>
<main><div class="grid" id="metrics"></div>
<section><h2>Endpoints</h2><div id="eps"></div></section>
<section><h2>Deliveries</h2><div id="dels"></div></section>
<section><h2>Dead-letter queue</h2><div id="dlq"></div></section>
<section><h2>Built-in receiver log</h2><div id="recv"></div></section></main>
<script>
const $=id=>document.getElementById(id);
async function j(u,o){const r=await fetch(u,o);return r.json()}
function table(rows,cols){if(!rows.length)return '<p class=sub>None yet.</p>';
 return '<table><tr>'+cols.map(c=>'<th>'+c[0]+'</th>').join('')+'</tr>'+
 rows.map(r=>'<tr>'+cols.map(c=>'<td>'+c[1](r)+'</td>').join('')+'</tr>').join('')+'</table>'}
async function load(){
 const m=await j('/api/metrics'),eps=await j('/api/endpoints'),ds=await j('/api/deliveries'),
       dlq=await j('/api/dlq'),recv=await j('/api/receiver-log');
 $('metrics').innerHTML=[['Endpoints',m.endpoints],['Events',m.events],['Succeeded',m.succeeded],
  ['Pending',m.pending],['Dead-letter',m.dead],
  ['Success rate',m.successRate===null?'—':Math.round(m.successRate*100)+'%'],
  ['p95 latency',m.p95LatencyMs===null?'—':m.p95LatencyMs+' ms'],
  ['Attempts histogram','<code>'+JSON.stringify(m.attemptsHistogram)+'</code>']]
  .map(x=>'<div class=card><div class=big>'+x[1]+'</div>'+x[0]+'</div>').join('');
 $('eps').innerHTML=table(eps,[['ID',e=>e.id],['URL',e=>e.url],['Events',e=>e.eventTypes.join(', ')],
   ['Secret',e=>e.secret],['Circuit',e=>'<span class=badge>'+e.circuit.state+'</span>']]);
 const cols=[['Delivery',d=>d.id],['Event',d=>d.eventId],['Status',d=>'<span class="badge '+d.status+'">'+d.status+'</span>'],
   ['Attempts',d=>d.attempts.map(a=>'#'+a.n+' '+(a.status||a.error)+' '+a.latencyMs+'ms').join('<br>')||'—'],
   ['Action',d=>d.status==='succeeded'?'':'<button onclick="replay(\\''+d.id+'\\')">Replay</button>']];
 $('dels').innerHTML=table(ds,cols); $('dlq').innerHTML=table(dlq,cols);
 $('recv').innerHTML=table(recv,[['At',r=>new Date(r.at).toLocaleTimeString()],['Event',r=>r.event],
   ['Signature',r=>r.signature],['Body',r=>'<code>'+r.body.slice(0,140)+'</code>']]);
}
async function demo(){await j('/api/endpoints',{method:'POST',headers:{'content-type':'application/json'},
 body:JSON.stringify({url:location.origin+'/receiver',eventTypes:['*']})});await sendEvent()}
async function addEp(){const r=await j('/api/endpoints',{method:'POST',headers:{'content-type':'application/json'},
 body:JSON.stringify({url:$('url').value,eventTypes:['*']})});
 if(r.error)alert('Rejected: '+r.error);load()}
async function sendEvent(){await j('/api/events',{method:'POST',headers:{'content-type':'application/json'},
 body:JSON.stringify({type:'demo.ping',payload:{hello:'world',at:Date.now()},
 idempotencyKey:'demo-'+Date.now()})});setTimeout(load,400)}
async function replay(id){await j('/api/deliveries/'+id+'/replay',{method:'POST'});load()}
load();setInterval(load,3000);
</script></body></html>`;
