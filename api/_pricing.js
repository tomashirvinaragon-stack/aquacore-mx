// AquaCore MX - Precios dinámicos
// Precio de venta = precio de lista Equipesca × tipo de cambio (si es en dólares)
//                   × 1.07 (logística) × 1.16 (IVA) × 1.042 (comisión Mercado Pago)
//
// Tipo de cambio:
//  1) El que captura el administrador en /inventario ("Dólar de hoy", el de Equipesca).
//     Es válido por 72 horas (cubre fines de semana).
//  2) Si no hay captura vigente: FIX de Banxico + 2.3% (diferencia observada con Equipesca, dic 2026).
//  3) Si Banxico no responde: último tipo de cambio conocido.
import fs from 'node:fs';
import path from 'node:path';
import { dbConfigured, getPricingConfig } from './_db.js';

export const PRICE_FACTOR=1.07*1.16*1.042;
const MANUAL_VALID_MS=72*60*60*1000;
const FALLBACK_MARKUP=Number(process.env.PRICING_FX_MARKUP||0.023);
const CACHE_MS=5*60*1000;
const FIX_CACHE_MS=6*60*60*1000;

let cache=null,cacheAt=0;
let fixCache=null,fixAt=0;

export function loadProducts(){
  const file=path.join(process.cwd(),'data','products.json');
  return JSON.parse(fs.readFileSync(file,'utf8'));
}

async function fetchFix(){
  if(fixCache&&Date.now()-fixAt<FIX_CACHE_MS) return fixCache;
  // Banxico: página pública del FIX (no requiere token)
  try{
    const r=await fetch('https://www.banxico.org.mx/tipcamb/llenarTiposCambioAction.do?idioma=sp',{signal:AbortSignal.timeout(6000)});
    if(r.ok){
      const html=await r.text();
      const i=html.search(/FIX/i);
      const m=i>=0?html.slice(i).match(/(\d{2}\/\d{2}\/\d{4})[\s\S]{0,400}?(\d{2}\.\d{4})/):null;
      const v=m?Number(m[2]):NaN;
      if(v>10&&v<40){fixCache={rate:v,date:m[1],source:'banxico_fix'};fixAt=Date.now();return fixCache}
    }
  }catch(err){console.error('Banxico FIX no disponible',err?.message)}
  // Respaldo: tipo de cambio de mercado
  try{
    const r=await fetch('https://open.er-api.com/v6/latest/USD',{signal:AbortSignal.timeout(6000)});
    const j=await r.json();
    const v=Number(j?.rates?.MXN);
    if(v>10&&v<40){fixCache={rate:v,date:j?.time_last_update_utc||null,source:'mercado'};fixAt=Date.now();return fixCache}
  }catch(err){console.error('Tipo de cambio de respaldo no disponible',err?.message)}
  return null;
}

async function resolveConfig(){
  let cfg=null;
  if(dbConfigured()){
    try{cfg=await getPricingConfig()}catch(err){console.error('Config de precios no disponible',err?.message)}
  }
  cfg=cfg||{};
  const manualAt=cfg.usd_mxn_set_at?Date.parse(cfg.usd_mxn_set_at):0;
  const manualRate=Number(cfg.usd_mxn);
  let fx;
  if(manualRate>10&&manualAt&&Date.now()-manualAt<MANUAL_VALID_MS){
    fx={rate:manualRate,source:'equipesca',set_at:cfg.usd_mxn_set_at};
  }else{
    const fix=await fetchFix();
    if(fix) fx={rate:Number((fix.rate*(1+FALLBACK_MARKUP)).toFixed(4)),source:`${fix.source}+${Math.round(FALLBACK_MARKUP*1000)/10}%`,fix:fix.rate,fix_date:fix.date};
    else if(manualRate>10) fx={rate:manualRate,source:'equipesca_vencido',set_at:cfg.usd_mxn_set_at};
    else fx={rate:Number(process.env.PRICING_DEFAULT_USD_MXN||20.38),source:'predeterminado'};
  }
  return {fx,listPrices:cfg.list_prices&&typeof cfg.list_prices==='object'?cfg.list_prices:{},listUpdatedAt:cfg.list_prices_updated_at||null};
}

export async function getPricing({fresh=false}={}){
  if(!fresh&&cache&&Date.now()-cacheAt<CACHE_MS) return cache;
  cache=await resolveConfig();cacheAt=Date.now();
  return cache;
}

export function clearPricingCache(){cache=null;cacheAt=0}

// Devuelve {price, list_price, list_currency, dynamic}
export function priceFor(product,pricing){
  const override=pricing?.listPrices?.[String(product.id)];
  const list=Number(override?.p??product.list_price);
  const currency=String(override?.c??product.list_currency??'').toUpperCase();
  if(!(list>0)||!['USD','MXN'].includes(currency)){
    return {price:Number(product.price||0),dynamic:false};
  }
  const rate=currency==='USD'?Number(pricing?.fx?.rate||0):1;
  if(!(rate>0)) return {price:Number(product.price||0),dynamic:false};
  return {price:Number((list*rate*PRICE_FACTOR).toFixed(2)),list_price:list,list_currency:currency,dynamic:true};
}

export async function pricedProducts(products){
  const pricing=await getPricing();
  return products.map(p=>({...p,price:priceFor(p,pricing).price}));
}
