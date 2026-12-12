const B='localhost:8787', N=100, wait=(ms)=>new Promise(r=>setTimeout(r,ms));
(async()=>{
  const {token}=await (await fetch(`http://${B}/api/login`,{method:'POST',body:JSON.stringify({password:process.env.ADMIN_PASSWORD})})).json();
  const lat=[]; let sent=0,got=0;
  const open=(u,f,p)=>new Promise((r,j)=>{const w=new WebSocket(u,p);w.onopen=()=>r(w);w.onerror=j;w.onmessage=f});
  const vs=await Promise.all(Array.from({length:N},()=>open(`ws://${B}/ws`,e=>{const m=JSON.parse(e.data);if(m.t==='s'&&sent&&m.st.screen){got++;lat.push(Date.now()-sent)}})));
  const a=await open(`ws://${B}/ws?role=admin`,()=>{},['lb',token]);
  const act=(o)=>a.send(JSON.stringify({t:'act',...o})); act({a:'live'}); await wait(1000);
  for(let i=0;i<20;i++){got=0;sent=Date.now();act({a:'screen',v:i%2?'black':'waiting'});await wait(300);if(got<N)console.log('missed',N-got)}
  sent=0; act({a:'end'}); await wait(500); lat.sort((x,y)=>x-y);
  console.log({viewers:vs.length,deliveries:lat.length,p50:lat[lat.length>>1],p95:lat[Math.floor(lat.length*.95)],max:lat.at(-1)});
  process.exit(0);
})();
