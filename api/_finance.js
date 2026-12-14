// AquaCore MX - Resumen financiero mensual
// Ganancia por venta: 15% del precio de lista en motores, 20% en lo demás.
// El precio de venta = lista × 1.07 × 1.16 × 1.042, así que lista = venta / PRICE_FACTOR.
// ISR estimado: RESICO personas físicas, sobre lo cobrado sin IVA (tabla mensual art. 113-E LISR).
import { PRICE_FACTOR } from './_pricing.js';

export const MARGIN_MOTORS=0.15;
export const MARGIN_OTHERS=0.20;
const RESICO=[[25000,0.01],[50000,0.011],[83333.33,0.015],[208333.33,0.02],[Infinity,0.025]];

export function resicoRate(monthlyIncome){
  for(const [limit,rate] of RESICO) if(monthlyIncome<=limit) return rate;
  return 0.025;
}

function paid(o){
  const s=String(o?.payment_status||'').toLowerCase();
  return ['approved','paid','processed'].includes(s);
}

function monthKey(o){
  const d=new Date(o.paid_at||o.created_at||0);
  if(Number.isNaN(d.getTime())) return null;
  // Hora de Sonora (UTC-7)
  const local=new Date(d.getTime()-7*3600*1000);
  return `${local.getUTCFullYear()}-${String(local.getUTCMonth()+1).padStart(2,'0')}`;
}

export function financeSummary(orders,products,adSpend={},months=12){
  const catById=new Map((products||[]).map(p=>[Number(p.id),p.cat]));
  const byMonth=new Map();
  for(const o of orders||[]){
    const folio=String(o.folio||'');
    if(folio.startsWith('INV-')||folio.startsWith('CFG-')) continue;
    if(String(o.admin_status||'active').toLowerCase()==='canceled') continue;
    if(!paid(o)) continue;
    const key=monthKey(o);
    if(!key) continue;
    const m=byMonth.get(key)||{month:key,orders:0,sales:0,shipping:0,profit:0,motors_sales:0,others_sales:0};
    m.orders+=1;
    m.shipping+=Number(o.shipping_amount||0);
    for(const x of Array.isArray(o.items)?o.items:[]){
      if(!x||x._type) continue;
      const total=Number(x.total??(Number(x.unit_price||0)*Number(x.qty||0)))||0;
      const cat=String(catById.get(Number(x.id))||x.category||'');
      const isMotor=/motor|mercury/i.test(cat);
      m.sales+=total;
      if(isMotor) m.motors_sales+=total; else m.others_sales+=total;
      m.profit+=total/PRICE_FACTOR*(isMotor?MARGIN_MOTORS:MARGIN_OTHERS);
    }
    byMonth.set(key,m);
  }

  // Últimos N meses, incluido el actual aunque no tenga ventas
  const now=new Date(Date.now()-7*3600*1000);
  const out=[];
  for(let i=0;i<months;i++){
    const d=new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth()-i,1));
    const key=`${d.getUTCFullYear()}-${String(d.getUTCMonth()+1).padStart(2,'0')}`;
    const m=byMonth.get(key)||{month:key,orders:0,sales:0,shipping:0,profit:0,motors_sales:0,others_sales:0};
    const cobrado=m.sales+m.shipping;
    const base=cobrado/1.16;
    const rate=resicoRate(base);
    const isr=base*rate;
    const ads=Number(adSpend?.[key]||0);
    const r=v=>Number(v.toFixed(2));
    out.push({
      month:key,
      orders:m.orders,
      sales:r(cobrado),
      motors_sales:r(m.motors_sales),
      others_sales:r(m.others_sales),
      gross_profit:r(m.profit),
      isr_rate:rate,
      isr:r(isr),
      ad_spend:r(ads),
      net_profit:r(m.profit-isr-ads)
    });
  }
  return out;
}
