import crypto from 'node:crypto';
import { dbConfigured, listOrders, listOrdersAll, updateOrderByFolio, getFinanceConfig, saveFinanceConfig, getOrderByFolio, listLeads, listRecentOrders } from './_db.js';
import { financeSummary } from './_finance.js';
import { loadProducts } from './_pricing.js';

function getAdminPassword(){
  return (
    process.env.AQUACORE_ADMIN_PASSWORD ||
    process.env['CONTRASEÑA_DE_ADMINISTRADOR_DE_AQUACORE'] ||
    process.env['CONTRASENA_DE_ADMINISTRADOR_DE_AQUACORE'] ||
    process.env['CONTRASEÑA_DE_ADMINISTRADOR_DE_AQUACORE_MX'] ||
    process.env['CONTRASENA_DE_ADMINISTRADOR_DE_AQUACORE_MX'] ||
    ''
  );
}

function same(a,b){
  const ha=crypto.createHash('sha256').update(String(a||'')).digest();
  const hb=crypto.createHash('sha256').update(String(b||'')).digest();
  return crypto.timingSafeEqual(ha,hb);
}

function authorized(req){
  const expected=getAdminPassword();
  const supplied=req.headers['x-admin-password'];
  return Boolean(expected&&supplied&&same(expected,supplied));
}

function normalizeStatus(s){
  const x=String(s||'').toLowerCase();
  if(['approved','paid','processed'].includes(x)) return 'approved';
  if(['failed','canceled','cancelled','rejected'].includes(x)) return 'failed';
  if(['refunded','charged_back'].includes(x)) return x;
  if(['pending','created','action_required','in_process'].includes(x)) return 'pending';
  return x||'pending';
}

function adminState(o){
  return String(o?.admin_status||'active').toLowerCase();
}

const FOLLOWUP=['nuevo','contactado','cotizado','vendido','perdido'];
function followupOf(o){
  const f=(Array.isArray(o?.items)?o.items:[]).find(x=>x&&x._type==='followup');
  return {status:FOLLOWUP.includes(f?.status)?f.status:'nuevo',note:f?.note||'',updated_at:f?.updated_at||null};
}
function leadOf(o){
  return (Array.isArray(o?.items)?o.items:[]).find(x=>x&&x._type==='lead')||null;
}
function slim(o){
  const lead=leadOf(o);
  const products=(Array.isArray(o.items)?o.items:[]).filter(x=>x&&!x._type).map(x=>({id:x.id,name:x.name,code:x.code,qty:x.qty,total:x.total}));
  return {
    folio:o.folio,
    created_at:o.created_at,
    customer_name:o.customer_name,
    customer_phone:o.customer_phone,
    customer_email:o.customer_email,
    city:o.city,
    state:o.state,
    total:Number(o.subtotal||0)+Number(o.shipping_amount||0),
    payment_status:o.payment_status,
    payment_status_detail:o.payment_status_detail,
    kind:lead?.kind||null,
    ref:lead?.ref||null,
    source:lead?.source||null,
    from_ad:Boolean(lead?.from_ad),
    utm_campaign:lead?.utm_campaign||null,
    utm_content:lead?.utm_content||null,
    products,
    followup:followupOf(o)
  };
}

async function followupView(){
  const now=Date.now();
  const from30=new Date(now-30*24*3600*1000).toISOString();
  const from60=new Date(now-60*24*3600*1000).toISOString();
  const [orders,leads]=await Promise.all([listRecentOrders({from:from30}),listLeads({from:from60})]);
  const open=o=>!['vendido','perdido'].includes(followupOf(o).status)&&adminState(o)==='active';

  const rescueOrders=(Array.isArray(orders)?orders:[]).filter(o=>{
    if(!open(o)) return false;
    const st=normalizeStatus(o.payment_status);
    const age=now-new Date(o.created_at).getTime();
    return st==='failed'||(st==='pending'&&age>30*60*1000);
  }).map(o=>({...slim(o),kind:normalizeStatus(o.payment_status)==='failed'?'pago_rechazado':'pago_sin_terminar'}));
  const leadRows=Array.isArray(leads)?leads:[];
  const rescueLeads=leadRows.filter(o=>open(o)&&leadOf(o)?.kind!=='whatsapp'&&new Date(o.created_at).getTime()>=now-30*24*3600*1000).map(slim);
  const rescue=[...rescueOrders,...rescueLeads].sort((a,b)=>String(b.created_at).localeCompare(String(a.created_at)));

  const list=leadRows.map(slim);
  const byStatus=Object.fromEntries(FOLLOWUP.map(k=>[k,0]));
  const byProduct=new Map(), byCampaign=new Map();
  let fromAd=0;
  for(const l of list){
    byStatus[l.followup.status]++;
    if(l.from_ad) fromAd++;
    const pname=l.products[0]?.name||'Consulta general';
    const pp=byProduct.get(pname)||{name:pname,leads:0,sold:0};
    pp.leads++; if(l.followup.status==='vendido') pp.sold++;
    byProduct.set(pname,pp);
    const cname=l.utm_campaign||(l.from_ad?'Anuncio (sin nombre)':'Orgánico / directo');
    const cc=byCampaign.get(cname)||{name:cname,leads:0,sold:0};
    cc.leads++; if(l.followup.status==='vendido') cc.sold++;
    byCampaign.set(cname,cc);
  }
  const top=m=>[...m.values()].sort((a,b)=>b.leads-a.leads).slice(0,8);
  return {
    rescue,
    leads:list.slice(0,300),
    summary:{total:list.length,fromAd,byStatus,byProduct:top(byProduct),byCampaign:top(byCampaign)}
  };
}

export default async function handler(req,res){
  res.setHeader('cache-control','no-store');
  if(!getAdminPassword()) return res.status(503).json({error:'Panel administrativo no configurado'});
  if(!authorized(req)) return res.status(401).json({error:'Contraseña incorrecta'});
  if(!dbConfigured()) return res.status(503).json({error:'Base de datos de pedidos no configurada'});

  if(req.method==='POST'&&req.body?.action==='set_ad_spend'){
    try{
      const month=String(req.body?.month||'');
      const amount=Number(String(req.body?.amount??'').replace(/[$,\s]/g,''));
      if(!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({error:'Mes no válido'});
      if(!(amount>=0&&amount<10_000_000)) return res.status(400).json({error:'Monto no válido'});
      const cfg=await getFinanceConfig();
      cfg.ad_spend={...(cfg.ad_spend||{}),[month]:Number(amount.toFixed(2))};
      await saveFinanceConfig(cfg);
      return res.status(200).json({ok:true});
    }catch(err){
      console.error('Ad spend error',err);
      return res.status(500).json({error:'No se pudo guardar el gasto',details:String(err?.message||'').slice(0,300)});
    }
  }

  if(req.method==='GET'&&String(req.query?.view||'')==='followup'){
    try{
      return res.status(200).json({ok:true,...(await followupView())});
    }catch(err){
      console.error('Followup view error',err);
      return res.status(500).json({error:'No se pudo cargar el seguimiento',details:String(err?.message||'').slice(0,300)});
    }
  }

  if(req.method==='POST'&&req.body?.action==='followup'){
    try{
      const folio=String(req.body?.folio||'');
      const status=String(req.body?.status||'');
      if(!folio||!FOLLOWUP.includes(status)) return res.status(400).json({error:'Estado no válido'});
      const row=await getOrderByFolio(folio);
      if(!row) return res.status(404).json({error:'No encontrado'});
      const items=(Array.isArray(row.items)?row.items:[]).filter(x=>!x||x._type!=='followup');
      const note=req.body?.note===undefined?followupOf(row).note:String(req.body.note||'').trim().slice(0,500);
      await updateOrderByFolio(folio,{items:[...items,{_type:'followup',status,note,updated_at:new Date().toISOString()}]});
      return res.status(200).json({ok:true});
    }catch(err){
      console.error('Followup error',err);
      return res.status(500).json({error:'No se pudo guardar',details:String(err?.message||'').slice(0,300)});
    }
  }

  if(req.method==='GET'&&String(req.query?.view||'')==='finance'){
    try{
      const from=new Date(Date.now()-400*24*3600*1000).toISOString();
      const [orders,cfg]=await Promise.all([listOrdersAll({from,max:20000}),getFinanceConfig()]);
      return res.status(200).json({ok:true,months:financeSummary(orders,loadProducts(),cfg.ad_spend||{},12)});
    }catch(err){
      console.error('Finance summary error',err);
      return res.status(500).json({error:'No se pudo calcular el resumen',details:String(err?.message||'').slice(0,300)});
    }
  }

  if(req.method==='POST'){
    try{
      const {folio,action}=req.body||{};
      if(!folio||!action) return res.status(400).json({error:'Acción incompleta'});
      const now=new Date().toISOString();
      let patch;

      if(action==='fulfillment'){
        const status=String(req.body?.fulfillment_status||'to_fulfill').toLowerCase();
        const allowed=['to_fulfill','preparing','shipped','delivered'];
        if(!allowed.includes(status)) return res.status(400).json({error:'Estado de entrega no válido'});
        const all=await listOrders(500);
        const current=(Array.isArray(all)?all:[]).find(o=>String(o.folio)===String(folio));
        if(!current) return res.status(404).json({error:'Pedido no encontrado'});
        const items=Array.isArray(current.items)?current.items.filter(x=>!x||x._type!=='fulfillment'):[];
        const fulfillment={
          _type:'fulfillment',
          status,
          carrier:String(req.body?.carrier||'').trim().slice(0,120),
          tracking_number:String(req.body?.tracking_number||'').trim().slice(0,180),
          updated_at:now
        };
        patch={items:[...items,fulfillment]};
      }else if(action==='cancel'){
        patch={admin_status:'canceled',canceled_at:now};
      }else if(action==='archive'){
        patch={admin_status:'archived',archived_at:now};
      }else if(action==='restore'){
        patch={admin_status:'active',archived_at:null,canceled_at:null};
      }else{
        return res.status(400).json({error:'Acción no válida'});
      }

      const rows=await updateOrderByFolio(String(folio),patch);
      if(!rows||!rows.length) return res.status(404).json({error:'Pedido no encontrado'});
      return res.status(200).json({ok:true,order:rows[0]});
    }catch(err){
      console.error('Admin order action error',err);
      return res.status(500).json({
        error:'No se pudo actualizar el pedido',
        details:String(err?.message||'Error de base de datos desconocido').slice(0,500)
      });
    }
  }

  if(req.method!=='GET') return res.status(405).json({error:'Método no permitido'});

  try{
    const all=await listOrders(500);
    const status=String(req.query?.status||'all').toLowerCase();
    const q=String(req.query?.q||'').trim().toLowerCase();
    const rows=(Array.isArray(all)?all:[]).filter(o=>String(o.payment_status||'').toLowerCase()!=='inventory'&&!String(o.folio||'').startsWith('INV-')&&!String(o.folio||'').startsWith('CFG-'));
    const active=rows.filter(o=>adminState(o)!=='archived');
    const activeNotCanceled=active.filter(o=>adminState(o)!=='canceled');
    let orders;

    if(status==='archived'){
      orders=rows.filter(o=>adminState(o)==='archived');
    }else if(status==='canceled'){
      orders=rows.filter(o=>adminState(o)==='canceled');
    }else if(status==='all'){
      orders=active;
    }else{
      orders=activeNotCanceled.filter(o=>normalizeStatus(o.payment_status)===status);
    }

    if(q){
      orders=orders.filter(o=>[
        o.folio,o.customer_name,o.customer_email,o.customer_phone,o.city,o.state,o.mp_order_id,o.payment_id
      ].some(v=>String(v||'').toLowerCase().includes(q)));
    }

    const approved=activeNotCanceled.filter(o=>normalizeStatus(o.payment_status)==='approved');
    const pending=activeNotCanceled.filter(o=>normalizeStatus(o.payment_status)==='pending');
    const failed=activeNotCanceled.filter(o=>normalizeStatus(o.payment_status)==='failed');
    const refunded=activeNotCanceled.filter(o=>normalizeStatus(o.payment_status)==='refunded');
    const canceled=active.filter(o=>adminState(o)==='canceled');
    const archived=rows.filter(o=>adminState(o)==='archived');
    const approvedSales=approved.reduce((s,o)=>s+Number(o.subtotal||0)+Number(o.shipping_amount||0),0);

    return res.status(200).json({
      ok:true,
      stats:{
        totalOrders:active.length,
        approvedOrders:approved.length,
        pendingOrders:pending.length,
        failedOrders:failed.length,
        refundedOrders:refunded.length,
        canceledOrders:canceled.length,
        archivedOrders:archived.length,
        approvedSales:Number(approvedSales.toFixed(2))
      },
      orders
    });
  }catch(err){
    console.error('Admin orders error',err);
    return res.status(500).json({
      error:'No se pudieron cargar los pedidos',
      details:String(err?.message||'Error de base de datos desconocido').slice(0,500)
    });
  }
}
