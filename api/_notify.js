// Avisos por correo para AquaCore MX (vía Resend: https://resend.com).
// Variables en Vercel:
//   RESEND_API_KEY  -> llave de Resend (la pone el dueño, nunca en el código)
//   AVISOS_EMAIL    -> correo donde llegan los avisos (puede ser varios separados por coma)
//   AVISOS_FROM     -> opcional, remitente verificado. Si no hay dominio propio se usa onboarding@resend.dev,
//                      que solo puede enviar al correo con el que se creó la cuenta de Resend.
const SITE='https://aquacore-mx.vercel.app';

export function notifyConfigured(){
  return Boolean(process.env.RESEND_API_KEY&&process.env.AVISOS_EMAIL);
}

const money=n=>new Intl.NumberFormat('es-MX',{style:'currency',currency:'MXN'}).format(Number(n||0));
const esc=s=>String(s??'').replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));

function waLink(phone,text){
  let d=String(phone||'').replace(/\D/g,'');
  if(d.length===10) d='52'+d;
  if(!d) return '';
  return `https://wa.me/${d}?text=${encodeURIComponent(text)}`;
}

export async function sendEmail({subject,html,text}){
  if(!notifyConfigured()) return {sent:false,reason:'not_configured'};
  const to=String(process.env.AVISOS_EMAIL).split(',').map(s=>s.trim()).filter(Boolean);
  const from=process.env.AVISOS_FROM||'AquaCore MX <onboarding@resend.dev>';
  try{
    const r=await fetch('https://api.resend.com/emails',{
      method:'POST',
      headers:{authorization:`Bearer ${process.env.RESEND_API_KEY}`,'content-type':'application/json'},
      body:JSON.stringify({from,to,subject:String(subject).slice(0,200),html,text})
    });
    const out=await r.json().catch(()=>({}));
    if(!r.ok){
      console.error('AQUACORE_EMAIL_ERROR',{status:r.status,message:out?.message||out?.name||null});
      return {sent:false,reason:`HTTP ${r.status}`};
    }
    return {sent:true,id:out?.id||null};
  }catch(err){
    console.error('AQUACORE_EMAIL_ERROR',err?.message||err);
    return {sent:false,reason:'network'};
  }
}

function productLines(row){
  return (Array.isArray(row?.items)?row.items:[]).filter(x=>x&&!x._type);
}

const KIND_TITLES={
  checkout:'🛒 Pedido nuevo: esperando pago',
  approved:'✅ PAGO APROBADO',
  failed:'⚠️ Pago rechazado: por rescatar',
  cotizar_envio:'📦 Pedido por cotizar envío',
  confirmar_existencia:'🚤 Cliente quiere confirmar existencia',
  sin_existencia:'⚠️ Intento de compra sin existencia'
};

const KIND_HINT={
  checkout:'El cliente fue enviado a Mercado Pago. Si en 30 minutos no paga, aparece en "Por rescatar" de tu panel.',
  approved:'Prepara el pedido y márcalo como "Preparando" en el panel. Si pidió factura, los datos están en el detalle.',
  failed:'Mercado Pago rechazó el pago. Escríbele hoy y ofrécele transferencia u otra tarjeta.',
  cotizar_envio:'La compra es menor a $5,000: cotiza el flete y mándale el total por WhatsApp.',
  confirmar_existencia:'Confirma existencia del motor en Equipesca y contéstale lo antes posible.',
  sin_existencia:'Ofrécele un producto similar o la fecha en que vuelve a haber.'
};

const KIND_WA_MSG={
  checkout:(n,f)=>`Hola ${n}, te escribo de AquaCore MX por tu pedido ${f}. ¿Pudiste completar el pago? Si se te complicó, con gusto te ayudo o te paso datos para transferencia.`,
  approved:(n,f)=>`Hola ${n}, gracias por tu compra en AquaCore MX. Recibimos el pago de tu pedido ${f} y ya lo estamos preparando. Te comparto la guía en cuanto salga.`,
  failed:(n,f)=>`Hola ${n}, te escribo de AquaCore MX. Vimos que el pago de tu pedido ${f} no pasó en Mercado Pago. ¿Te ayudo a intentarlo con otra tarjeta o prefieres transferencia?`,
  cotizar_envio:(n,f)=>`Hola ${n}, gracias por tu pedido ${f} en AquaCore MX. Ya estoy cotizando el envío a tu domicilio y te paso el total en unos minutos.`,
  confirmar_existencia:(n,f)=>`Hola ${n}, te escribo de AquaCore MX por tu pedido ${f}. Ya estoy confirmando la existencia del motor y te aviso en unos minutos.`,
  sin_existencia:(n,f)=>`Hola ${n}, te escribo de AquaCore MX por tu pedido ${f}. Ese producto se nos agotó, pero tengo opciones similares que te pueden servir. ¿Te las comparto?`
};

// kind: checkout | approved | failed | cotizar_envio | confirmar_existencia | sin_existencia
export async function notifyOrder(row,kind){
  if(!notifyConfigured()||!row) return {sent:false,reason:'not_configured'};
  const lines=productLines(row);
  const total=Number(row.subtotal||0)+Number(row.shipping_amount||0);
  const name=String(row.customer_name||'').trim()||'Cliente';
  const first=name.split(/\s+/)[0];
  const invoice=(row.items||[]).some(x=>x&&x._type==='invoice');
  const lead=(row.items||[]).find(x=>x&&x._type==='lead')||{};
  const wa=waLink(row.customer_phone,(KIND_WA_MSG[kind]||KIND_WA_MSG.checkout)(first,row.folio));
  const title=KIND_TITLES[kind]||'Aviso de pedido';
  const subject=`${title} · ${money(total)} · ${name}`;
  const place=[row.city,row.state].filter(Boolean).join(', ');
  const campaign=lead.utm_campaign||(row.items||[]).find(x=>x&&x._type==='meta_tracking')?.utm_campaign||'';

  const rows=lines.map(x=>`<tr><td style="padding:6px 8px;border-bottom:1px solid #eee">${esc(x.qty)} × ${esc(x.name)}<br><small style="color:#777">${esc(x.code||'')}</small></td><td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right;white-space:nowrap">${money(x.total)}</td></tr>`).join('');
  const html=`<div style="font-family:Arial,sans-serif;max-width:560px;color:#17354f">
<h2 style="margin:0 0 6px;color:#062b4d">${esc(title)}</h2>
<p style="margin:0 0 14px;color:#555">${esc(KIND_HINT[kind]||'')}</p>
<p style="font-size:22px;margin:0 0 12px"><b>${money(total)}</b> · folio <b>${esc(row.folio)}</b></p>
<p style="margin:0 0 12px"><b>${esc(name)}</b><br>Tel: ${esc(row.customer_phone||'—')}<br>Correo: ${esc(row.customer_email||'—')}<br>${esc(place||'')} ${esc(row.zip||'')}${invoice?'<br><b>Pidió factura</b>':''}${campaign?`<br>Campaña: ${esc(campaign)}`:''}</p>
<table style="width:100%;border-collapse:collapse;margin-bottom:14px">${rows}</table>
${row.payment_status_detail&&kind==='failed'?`<p style="color:#a62c3a">Motivo: ${esc(row.payment_status_detail)}</p>`:''}
<p>${wa?`<a href="${wa}" style="display:inline-block;background:#0b8f55;color:#fff;padding:11px 16px;border-radius:10px;text-decoration:none;font-weight:bold">Escribirle por WhatsApp</a> `:''}
<a href="${SITE}/admin.html" style="display:inline-block;background:#0876b7;color:#fff;padding:11px 16px;border-radius:10px;text-decoration:none;font-weight:bold">Abrir panel</a></p>
</div>`;
  const text=[title,`${money(total)} · ${row.folio}`,name,`Tel: ${row.customer_phone||'—'}`,...lines.map(x=>`${x.qty} x ${x.name} = ${money(x.total)}`),KIND_HINT[kind]||'',wa].filter(Boolean).join('\n');
  return sendEmail({subject,html,text});
}
