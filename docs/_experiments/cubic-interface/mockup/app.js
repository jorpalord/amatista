'use strict';
// Visual-only prototype. All data and responses are simulated; no network or persistence.
const faces = [
  { id:1, title:'CONVERSACIONES', label:'Chats', icon:'♧', rotation:[0,0] },
  { id:2, title:'DESARROLLO', label:'Código', icon:'⌘', rotation:[0,-90] },
  { id:3, title:'TAREAS', label:'Tareas', icon:'▤', rotation:[-90,0] },
  { id:4, title:'EVIDENCIA', label:'Evidencia', icon:'◇', rotation:[0,90] },
  { id:5, title:'MEMORIA', label:'Memoria', icon:'▱', rotation:[90,0] },
  { id:6, title:'SISTEMA', label:'Sistema', icon:'⚙', rotation:[0,-180] }
];
const iconPaths = [
  'M21 11.5a8 8 0 0 1-8 8H6l-4 3 1.5-6A8 8 0 1 1 21 11.5Z',
  'm8 5-6 7 6 7m8-14 6 7-6 7m-3-16-2 18',
  'M8 4H4v18h16V4h-4M9 2h6v5H9ZM7 12h10M7 17h7',
  'm2 7 10-5 10 5-10 5Zm0 5 10 5 10-5M2 17l10 5 10-5',
  'M3 5c0-4 18-4 18 0s-18 4-18 0Zm0 0v14c0 4 18 4 18 0V5M3 12c0 4 18 4 18 0',
  'm9 2 6 0 1 4 4 1 2 5-3 3 0 4-5 3-3-2-4 1-4-4 1-4-2-3 3-5 4 0Zm7 10a4 4 0 1 1-8 0 4 4 0 0 1 8 0'
];
for (const face of faces) face.icon=`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${iconPaths[face.id-1]}"/></svg>`;
const state = { selected:1, x:-28, y:-28, focused:false, chat:'A', drafts:{A:'',B:'',C:''}, messages:{A:[{role:'user',text:'Revisa el proyecto y propone el siguiente paso.'},{role:'ai',text:'Plan preparado. Revisa los cambios antes de continuar.'}],B:[{role:'ai',text:'Este chat de demostración conserva su estado al girar el cubo.'}],C:[{role:'ai',text:'Espacio disponible para una tercera conversación de ejemplo.'}]} };
const cube = document.querySelector('#cube');
const preview = document.querySelector('#preview');
const layer = document.querySelector('#focus-layer');
const focusContent = document.querySelector('#focus-content');
const stage = document.querySelector('#stage');
let returnFocus = null;
let drag = null;
let suppressClick = false;

function heading(face) { return `<header class="face-heading"><span class="face-icon" aria-hidden="true">${face.icon}</span><h3>${String(face.id).padStart(2,'0')} · ${face.title}</h3><span class="face-number">${String(face.id).padStart(2,'0')}</span></header>`; }
function content(face) {
  const head = heading(face);
  if (face.id === 1) return head + `<div class="tabs" role="group" aria-label="Conversaciones de ejemplo">${['A','B','C'].map(chat=>`<button class="tab ${state.chat===chat?'active':''}" data-chat="${chat}" aria-pressed="${state.chat===chat}">Chat ${chat}</button>`).join('')}</div><div class="model-row"><select aria-label="Modelo de demostración"><option>✧ Elegir modelo</option><option>Motor A · simulado</option><option>Motor B · simulado</option></select><span class="status" title="Estado simulado"><i></i>Conectado</span></div><div class="messages" aria-label="Mensajes de demostración"></div><form class="composer"><span class="attach" aria-hidden="true">♧</span><textarea rows="1" aria-label="Instrucción de demostración" placeholder="Escribe una instrucción…"></textarea><button class="send" aria-label="Enviar mensaje de demostración">➤</button></form>`;
  if (face.id === 2) return head + `<div class="code-tabs"><span>main.py</span><span>cambios.diff</span></div><div class="code">1  <b>import</b> os\n2  <b>from</b> pathlib <b>import</b> Path\n3\n4  <b>def</b> <em>siguiente_paso</em>():\n5      <b>return</b> <em>"revisar cambios"</em></div><div class="diff"><p>− return "analizar"</p><p>+ return "revisar cambios"</p></div><p class="task-foot">Vista de código ilustrativa · sin acceso a archivos</p>`;
  if (face.id === 3) return head + `<div class="task-list"><article class="task-card"><span class="task-icon">☑</span><strong>Revisar<br>cambios</strong><span class="pill">Hecha</span></article><article class="task-card"><span class="task-icon">▱</span><strong>Actualizar<br>documentación</strong><span class="pill amber">En curso</span></article><article class="task-card"><span class="task-icon">▱</span><strong>Definir<br>siguiente paso</strong><span class="pill muted">Pendiente</span></article></div><p class="task-foot">Plan de ejemplo · la dirección sigue en tus manos</p>`;
  const items = {
    4:[['Comprobaciones','Resultados de pruebas y observaciones.'],['Cambios revisables','Diferencias y decisiones pendientes.'],['Aceptación humana','La evidencia permanece junto al trabajo.']],
    5:[['Decisiones del proyecto','Contexto compartido entre perspectivas.'],['Historial','Las conversaciones no pertenecen a una cara.'],['Fuentes','Referencias y restricciones del trabajo.']],
    6:[['Conexiones','Proveedores y runtimes intercambiables.'],['Permisos','Controles existentes de Amatista.'],['Acceso remoto','Consulta del estado de las sesiones.']]
  };
  return head + `<div class="simple-list">${items[face.id].map(([title,text])=>`<div class="simple-item"><strong>${title}</strong><span>${text}</span></div>`).join('')}</div><p class="task-foot">Contenido simulado para definir la interfaz</p>`;
}
function hydrateChat(root) {
  const messages = root.querySelector('.messages');
  if (!messages) return;
  for (const message of state.messages[state.chat]) {
    const row = document.createElement('article'); row.className='message';
    const avatar=document.createElement('span'); avatar.className=`avatar ${message.role}`; avatar.textContent=message.role==='ai'?'✧':'●'; avatar.setAttribute('aria-hidden','true');
    const bubble=document.createElement('div'); bubble.className='bubble'; bubble.textContent=message.text;
    const time=document.createElement('time');time.textContent='Demo';bubble.append(time);row.append(avatar,bubble);messages.append(row);
  }
  root.querySelector('textarea').value=state.drafts[state.chat];
}
function renderSurface(root,face) { root.innerHTML=content(face);hydrateChat(root); }
function render() {
  for (const face of faces) {
    let surface=cube.querySelector(`[data-face="${face.id}"]`);
    if (!surface) {surface=document.createElement('section');surface.className=`cube-face face-${face.id}`;surface.dataset.face=face.id;surface.setAttribute('aria-label',face.title);cube.append(surface);}
    renderSurface(surface,face);
    const open=document.createElement('button');open.className='face-open';open.dataset.open=face.id;open.textContent='Enfocar esta cara ↗';surface.append(open);
  }
  const selected=faces[state.selected-1];renderSurface(preview,selected);
  if (state.focused) renderSurface(focusContent,selected);
  for (const button of document.querySelectorAll('[data-select]')) button.setAttribute('aria-pressed',String(Number(button.dataset.select)===state.selected));
  document.querySelector('#focus-title').textContent=selected.title;
  cube.style.transform=`rotateX(${state.x}deg) rotateY(${state.y}deg)`;
}
function selectFace(id,focus=false) {
  const face=faces[id-1];state.selected=id;state.x=face.rotation[0]-28;state.y=face.rotation[1]-28;render();
  document.querySelector('#announcement').textContent=`Cara ${id}: ${face.title}`;
  if (focus) openFocus();
}
function openFocus() {returnFocus=document.activeElement;state.focused=true;layer.hidden=false;render();document.querySelector('#close-focus').focus();}
function closeFocus(){state.focused=false;layer.hidden=true;returnFocus?.focus();}
for (const face of faces) {
  const nav=document.createElement('button');nav.dataset.select=face.id;nav.innerHTML=`<span class="nav-icon" aria-hidden="true">${face.icon}</span><span>${face.label}</span>`;nav.setAttribute('aria-pressed','false');document.querySelector('#dock').append(nav);
  const net=document.createElement('button');net.dataset.select=face.id;net.textContent=String(face.id).padStart(2,'0');net.title=face.title;net.setAttribute('aria-label',`Cara ${face.id}: ${face.title}`);net.setAttribute('aria-pressed','false');document.querySelector('#net').append(net);
}
document.addEventListener('click',event=>{
  const selection=event.target.closest('[data-select]');if(selection) selectFace(Number(selection.dataset.select));
  const open=event.target.closest('[data-open]');if(open) selectFace(Number(open.dataset.open),true);
  const tab=event.target.closest('[data-chat]');if(tab){state.chat=tab.dataset.chat;render();}
});
document.addEventListener('input',event=>{if(event.target.matches('.composer textarea'))state.drafts[state.chat]=event.target.value;});
document.addEventListener('submit',event=>{
  if(!event.target.matches('.composer'))return;event.preventDefault();
  const text=state.drafts[state.chat].trim();if(!text)return;
  state.messages[state.chat].push({role:'user',text},{role:'ai',text:'Mensaje conservado en esta demo. No se ha enviado a ningún modelo.'});state.drafts[state.chat]='';render();
  const root=state.focused?focusContent:preview;root.querySelector('textarea')?.focus();root.querySelector('.messages')?.scrollTo(0,100000);
});
document.querySelector('#previous').addEventListener('click',()=>selectFace((state.selected+4)%6+1));
document.querySelector('#next').addEventListener('click',()=>selectFace(state.selected%6+1));
document.querySelector('#reset').addEventListener('click',()=>selectFace(1));
document.querySelector('#expand').addEventListener('click',openFocus);
document.querySelector('#close-focus').addEventListener('click',closeFocus);
document.querySelector('#reference').addEventListener('click',()=>window.open('../assets/amatista-cubic-reference.png','_blank','noopener'));
layer.addEventListener('click',event=>{if(event.target===layer)closeFocus();});
document.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&state.focused){closeFocus();return;}
  if(state.focused&&event.key==='Tab'){
    const elements=[...layer.querySelectorAll('button,select,textarea,[tabindex="0"]')];const first=elements[0],last=elements.at(-1);
    if(event.shiftKey&&document.activeElement===first){event.preventDefault();last.focus();}else if(!event.shiftKey&&document.activeElement===last){event.preventDefault();first.focus();}return;
  }
  if(event.target.closest('textarea,input,select')||state.focused)return;
  if(/^[1-6]$/.test(event.key))selectFace(Number(event.key));
});
stage.addEventListener('pointerdown',event=>{
  if(event.button!==0||event.target.closest('button,textarea,select,.messages'))return;
  drag={x:event.clientX,y:event.clientY,rx:state.x,ry:state.y,moved:false};stage.setPointerCapture(event.pointerId);
});
stage.addEventListener('pointermove',event=>{
  if(!drag)return;const dx=event.clientX-drag.x,dy=event.clientY-drag.y;
  if(Math.abs(dx)+Math.abs(dy)>7)drag.moved=true;
  if(!drag.moved)return;stage.classList.add('dragging');state.x=drag.rx-dy*.32;state.y=drag.ry+dx*.32;cube.style.transform=`rotateX(${state.x}deg) rotateY(${state.y}deg)`;
});
function endDrag(event){if(!drag)return;suppressClick=drag.moved;drag=null;stage.classList.remove('dragging');if(stage.hasPointerCapture(event.pointerId))stage.releasePointerCapture(event.pointerId);}
stage.addEventListener('pointerup',endDrag);stage.addEventListener('pointercancel',endDrag);
stage.addEventListener('click',event=>{if(suppressClick){suppressClick=false;return;}if(event.target.closest('button,textarea,select,.messages'))return;const face=event.target.closest('[data-face]');if(face)selectFace(Number(face.dataset.face),true);});
render();
