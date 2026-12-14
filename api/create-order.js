import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { dbConfigured, upsertOrder, updateOrderByFolio, getInventoryByIds, saveLead, getOrderByFolio } from './_db.js';
import { notifyOrder } from './_notify.js';

import { trackingFromRequest } from './_meta-capi.js';
import { pricedProducts } from './_pricing.js';
const FREE_SHIPPING = 5000;

function loadProducts(){
  const file=path.join(process.cwd(),'data','products.json');
  return JSON.parse(fs.readFileSync(file,'utf8'));
}

function getBaseUrl(req){
  const proto=req.headers['x-forwarded-proto']||'https';
  const host=req.headers['x-forwarded-host']||req.headers.host;
  return `${proto}://${host}`;
}

function providerDetail(data){
  const parts=[];
  if(data?.error) parts.push(String(data.error));
  if(data?.message) parts.push(String(data.message));
  if(Array.isArray(data?.details)){
    for(const d of data.details.slice(0,3)){
      const code=d?.code||d?.error||d?.type;
      const desc=d?.description||d?.message||d?.detail;
      if(code||desc) parts.push([code,desc].filter(Boolean).join(': '));
    }
  }
  return parts.join(' | ')||'Respuesta inválida del proveedor de pago';
}

const str=(v,n=200)=>String(v??'').trim().slice(0,n);
const LEAD_KINDS=['whatsapp','cotizar_envio','confirmar_existencia','sin_existencia'];

function leadInfo(body,kind,ref){
  const u=body?.utm&&typeof body.utm==='object'?body.utm:{};
  return {
    _type:'lead',
    kind,
    ref,
    source:str(body?.source,40)||null,
    page:str(body?.page,300)||null,
    utm_source:str(u.utm_source,80)||null,
    utm_medium:str(u.utm_medium,80)||null,
    utm_campaign:str(u.utm_campaign,120)||null,
    utm_content:str(u.utm_content,120)||null,
    from_ad:Boolean(u.fbclid||u.utm_source),
    created_at:new Date().toISOString()
  };
}

function customerFields(customer){
  return {
    customer_name:str(customer?.name,250)||null,
    customer_email:str(customer?.email,250)||null,
    customer_phone:str(customer?.phone,40)||null,
    address:str(customer?.address,300)||null,
    city:str(customer?.city,120)||null,
    state:str(customer?.state,120)||null,
    zip:str(customer?.zip,10)||null,
    reference:str(customer?.reference,300)||null
  };
}

function lineItems(clean){
  return clean.map(({p,qty})=>({
    id:Number(p.id),
    name:p.name,
    code:p.code||null,
    qty,
    unit_price:Number(p.price),
    total:Number((Number(p.price)*qty).toFixed(2))
  }));
}

// Guarda como lead un pedido que no llegó a Mercado Pago (envío por cotizar, motor por confirmar, sin existencia)
// y manda aviso por correo. Nunca pisa un pedido real que ya exista con ese folio.
async function saveCustomerLead({orderId,customer,clean,kind,body}){
  if(!dbConfigured()||!orderId||!clean?.length) return null;
  try{
    const existing=await getOrderByFolio(String(orderId));
    if(existing&&String(existing.payment_status||'')!=='lead') return null;
    const alreadyNotified=Boolean(existing);
    const subtotal=Number(clean.reduce((s,x)=>s+Number(x.p.price)*x.qty,0).toFixed(2));
    const record={
      folio:str(orderId,64),
      ...customerFields(customer),
      items:[...lineItems(clean),leadInfo(body,kind,str(orderId,64))],
      subtotal,
      payment_status_detail:kind
    };
    const row=await saveLead(record);
    if(!alreadyNotified) await notifyOrder(row||record,kind);
    return row;
  }catch(err){
    console.error('AQUACORE_LEAD_SAVE_ERROR',err?.message||err);
    return null;
  }
}

async function handleLead(req,res){
  const body=req.body||{};
  const kind=LEAD_KINDS.includes(body.kind)?body.kind:'whatsapp';
  if(!dbConfigured()) return res.status(200).json({ok:true,stored:false});
  const byId=new Map((await pricedProducts(loadProducts())).map(p=>[Number(p.id),p]));

  if(kind==='whatsapp'){
    const ref=str(body.ref,12).toUpperCase().replace(/[^A-Z0-9]/g,'')||randomUUID().slice(0,6).toUpperCase();
    const p=byId.get(Number(body.productId));
    try{
      await saveLead({
        folio:`LEAD-${ref}`,
        customer_name:p?p.name.slice(0,250):'Consulta general por WhatsApp',
        items:[
          ...(p?[{id:Number(p.id),name:p.name,code:p.code||null,qty:1,unit_price:Number(p.price),total:Number(p.price)}]:[]),
          leadInfo(body,kind,ref)
        ],
        subtotal:p?Number(p.price):0,
        payment_status_detail:'whatsapp'
      });
    }catch(err){
      console.error('AQUACORE_LEAD_SAVE_ERROR',err?.message||err);
      return res.status(200).json({ok:true,stored:false});
    }
    return res.status(200).json({ok:true,stored:true,ref});
  }

  const {orderId,customer,lines}=body;
  if(!orderId||!Array.isArray(lines)||!lines.length||lines.length>40) return res.status(400).json({error:'Lead incompleto'});
  const clean=[];
  for(const line of lines){
    const p=byId.get(Number(line.id));
    if(!p) continue;
    clean.push({p,qty:Math.max(1,Math.min(99,Number(line.qty)||1))});
  }
  if(!clean.length) return res.status(400).json({error:'Lead sin productos'});
  const row=await saveCustomerLead({orderId,customer,clean,kind,body});
  return res.status(200).json({ok:true,stored:Boolean(row)});
}

export default async function handler(req,res){
  const accessToken=process.env.MERCADOPAGO_ACCESS_TOKEN;

  if(req.method==='GET'){
    try{
      const products=loadProducts();
      return res.status(200).json({
        ok:true,
        paymentsConfigured:Boolean(accessToken),
        catalogLoaded:Array.isArray(products)&&products.length>0,
        productCount:Array.isArray(products)?products.length:0,
        ordersDatabaseConfigured:dbConfigured()
      });
    }catch(err){
      console.error('Healthcheck catalog error:',err);
      return res.status(500).json({ok:false,paymentsConfigured:Boolean(accessToken),catalogLoaded:false});
    }
  }

  if(req.method!=='POST')return res.status(405).json({error:'Método no permitido'});

  if(req.body?.action==='lead'){
    try{return await handleLead(req,res)}
    catch(err){console.error('Lead error',err);return res.status(200).json({ok:true,stored:false})}
  }

  try{
    if(!accessToken)return res.status(503).json({error:'Pago en línea aún no activado',code:'PAYMENTS_NOT_CONFIGURED'});

    const {orderId,customer,lines,meta:clientMeta}=req.body||{};
    if(!orderId||!customer?.email||!Array.isArray(lines)||!lines.length){
      return res.status(400).json({error:'Pedido incompleto'});
    }

    const invoiceRequired=customer?.invoice_required==='yes'||customer?.invoice_required===true;
    const invoice=invoiceRequired?{
      rfc:String(customer.invoice_rfc||'').trim().toUpperCase(),
      name:String(customer.invoice_name||'').trim(),
      tax_regime:String(customer.invoice_tax_regime||'').trim(),
      cfdi_use:String(customer.invoice_cfdi_use||'').trim(),
      zip:String(customer.invoice_zip||'').trim()
    }:null;
    if(invoiceRequired&&(!invoice.rfc||!invoice.name||!invoice.tax_regime||!invoice.cfdi_use||!invoice.zip)){
      return res.status(400).json({error:'Faltan datos de facturación'});
    }

    const byId=new Map((await pricedProducts(loadProducts())).map(p=>[Number(p.id),p]));
    const clean=[];

    for(const line of lines){
      const id=Number(line.id);
      const qty=Math.max(1,Math.min(99,Number(line.qty)||1));
      const p=byId.get(id);
      if(!p||p.hidden)return res.status(400).json({error:`Producto no disponible: ${id}`});
      clean.push({p,qty});
    }

    if(dbConfigured()){
      try{
        const inventory=await getInventoryByIds(clean.map(x=>x.p.id));
        const byInventory=new Map((Array.isArray(inventory)?inventory:[]).map(x=>[Number(x.product_id),x]));
        for(const {p,qty} of clean){
          const inv=byInventory.get(Number(p.id));
          const available=Number(inv?.stock||0);
          if(inv?.managed && available<qty){
            await saveCustomerLead({orderId,customer,clean,kind:'sin_existencia',body:{...req.body,source:'checkout'}});
            return res.status(409).json({
              error:`No hay suficiente existencia de ${p.name}.`,
              code:'OUT_OF_STOCK',
              productId:Number(p.id),
              available,
              requested:qty
            });
          }
          if(p.cat==='Motores Mercury' && (!inv?.managed || available===1)){
            await saveCustomerLead({orderId,customer,clean,kind:'confirmar_existencia',body:{...req.body,source:'checkout'}});
            return res.status(409).json({
              error:`La existencia de ${p.name} debe confirmarse antes del pago.`,
              code:'CONFIRM_AVAILABILITY',
              productId:Number(p.id),
              available:inv?.managed?available:null
            });
          }
        }
      }catch(inventoryErr){
        console.error('No se pudo validar inventario antes del checkout',inventoryErr);
        return res.status(503).json({
          error:'No se pudo confirmar la existencia en este momento. Intenta nuevamente.',
          code:'STOCK_VALIDATION_UNAVAILABLE'
        });
      }
    }else if(clean.some(x=>x.p.cat==='Motores Mercury')){
      const motor=clean.find(x=>x.p.cat==='Motores Mercury')?.p;
      return res.status(409).json({
        error:`La existencia de ${motor?.name||'este motor Mercury'} debe confirmarse antes del pago.`,
        code:'CONFIRM_AVAILABILITY',
        productId:Number(motor?.id||0)||null
      });
    }

    const subtotal=Number(clean.reduce((s,x)=>s+Number(x.p.price)*x.qty,0).toFixed(2));

    if(subtotal<FREE_SHIPPING){
      await saveCustomerLead({orderId,customer,clean,kind:'cotizar_envio',body:{...req.body,source:'checkout'}});
      return res.status(409).json({
        error:'El pedido requiere cálculo de envío antes de cobrar.',
        code:'SHIPPING_REQUIRED',
        subtotal,
        missingForFreeShipping:Number((FREE_SHIPPING-subtotal).toFixed(2))
      });
    }

    const baseUrl=getBaseUrl(req);
    const items=clean.map(({p,qty})=>({
      title:String(p.name).slice(0,120),
      quantity:qty,
      unit_price:Number(p.price).toFixed(2)
    }));

    const body={
      type:'online',
      processing_mode:'manual',
      total_amount:subtotal.toFixed(2),
      external_reference:String(orderId).slice(0,64),
      payer:{email:String(customer.email).trim()},
      items,
      config:{
        online:{
          success_url:`${baseUrl}/success.html?folio=${encodeURIComponent(orderId)}`,
          failure_url:`${baseUrl}/failure.html?folio=${encodeURIComponent(orderId)}`,
          pending_url:`${baseUrl}/pending.html?folio=${encodeURIComponent(orderId)}`,
          auto_return:'approved'
        }
      }
    };

    const mpResponse=await fetch('https://api.mercadopago.com/v1/orders',{
      method:'POST',
      headers:{
        accept:'application/json',
        'content-type':'application/json',
        authorization:`Bearer ${accessToken}`,
        'x-idempotency-key':randomUUID()
      },
      body:JSON.stringify(body)
    });

    const data=await mpResponse.json().catch(()=>({}));

    if(!mpResponse.ok||!data.checkout_url){
      const details=providerDetail(data);
      console.error('Mercado Pago create-order error',{status:mpResponse.status,details});
      if(dbConfigured()){
        updateOrderByFolio(orderId,{payment_status:'failed',payment_status_detail:details}).catch(()=>{});
      }
      return res.status(502).json({
        error:'No fue posible iniciar el pago con Mercado Pago.',
        providerStatus:mpResponse.status,
        providerCode:data?.error||data?.code||null,
        details
      });
    }

    if(dbConfigured()){
      const orderRecord={
        folio:String(orderId),
        mp_order_id:String(data.id||'')||null,
        customer_name:String(customer.name||'').trim()||null,
        customer_email:String(customer.email||'').trim()||null,
        customer_phone:String(customer.phone||'').trim()||null,
        address:String(customer.address||'').trim()||null,
        city:String(customer.city||'').trim()||null,
        state:String(customer.state||'').trim()||null,
        zip:String(customer.zip||'').trim()||null,
        reference:String(customer.reference||'').trim()||null,
        items:[
          ...clean.map(({p,qty})=>({
            id:Number(p.id),
            name:p.name,
            code:p.code||null,
            qty,
            unit_price:Number(p.price),
            total:Number((Number(p.price)*qty).toFixed(2))
          })),
          ...(invoice?[{_type:'invoice',required:true,...invoice}]:[]),
          trackingFromRequest(req,clientMeta)
        ],
        subtotal,
        shipping_amount:0,
        shipping_status:'free',
        payment_status:'pending',
        payment_status_detail:'checkout_created',
        currency:'MXN',
        updated_at:new Date().toISOString()
      };
      try{
        const saved=await upsertOrder(orderRecord);
        await notifyOrder((Array.isArray(saved)&&saved[0])||orderRecord,'checkout');
      }catch(dbErr){
        console.error('No se pudo guardar el pedido en Supabase',dbErr);
      }
    }

    return res.status(200).json({
      checkoutUrl:data.checkout_url,
      mercadoPagoOrderId:data.id,
      externalReference:orderId,
      subtotal
    });
  }catch(err){
    console.error('Checkout error:',err);
    return res.status(500).json({error:'Error interno al generar el pago',details:err?.message||'Error desconocido'});
  }
}
