import Stripe from "stripe";
const reply=(body,status=200)=>Response.json(body,{status,headers:{"Cache-Control":"no-store"}});
export default async function(request){
 if(!["GET","POST"].includes(request.method))return reply({error:"Method not allowed"},405);
 const url=process.env.SUPABASE_URL?.replace(/\/$/,""), key=process.env.SUPABASE_SECRET_KEY||process.env.SUPABASE_SERVICE_ROLE_KEY;
 const token=request.headers.get("authorization");
 if(!url||!key||!process.env.STRIPE_SECRET_KEY)return reply({error:"Server configuration missing"},503);
 if(!token?.startsWith("Bearer "))return reply({error:"Sign in required"},401);
 try{
 const auth=await fetch(url+"/auth/v1/user",{headers:{apikey:key,Authorization:token}});
 if(!auth.ok)return reply({error:"Sign in required"},401);
 const user=await auth.json();
 if(user.email?.toLowerCase()!=="whiskeyrun14@outlook.com")return reply({error:"Not authorized"},403);
 const headers={apikey:key,Authorization:"Bearer "+key};
 async function read(path){const res=await fetch(url+"/rest/v1/"+path,{headers});if(!res.ok)throw Error("Database unavailable");return res.json();}
 const stripe=new Stripe(process.env.STRIPE_SECRET_KEY);
 if(request.method==="POST"){
 const {id}=await request.json();
 if(!/^\d+$/.test(String(id)))return reply({error:"Invalid order"},400);
 const [order]=await read("orders?select=stripe_session_id,payment_status&id=eq."+id);
 if(!order||order.payment_status!=="paid")return reply({error:"Order not confirmed paid"},400);
 const session=await stripe.checkout.sessions.retrieve(order.stripe_session_id);
 if(session.payment_status!=="paid")return reply({error:"Payment not confirmed"},400);
 await stripe.checkout.sessions.update(session.id,{metadata:{wrc_shipped:"yes"}});
 return reply({ok:true});
 }
 const page=Math.max(0,Math.min(10000,Number(new URL(request.url).searchParams.get("page"))||0));
 const orders=await read("orders?select=*&order=id.desc&limit=10&offset="+(page*10));
 const products=await read("products?select=id,name,image_url&limit=10000");
 const result=await Promise.all(orders.map(async o=>{
 let session=null, lines=[];
 try{session=await stripe.checkout.sessions.retrieve(o.stripe_session_id);lines=(await stripe.checkout.sessions.listLineItems(session.id,{limit:100,expand:["data.price.product"]})).data;}catch(e){console.error("Order detail lookup failed",o.id);}
 const shipping=session?.collected_information?.shipping_details||session?.shipping_details;
 const items=(lines.length?lines.map(l=>({name:l.description,quantity:l.quantity,photo:l.price?.product?.images?.[0],product_id:l.price?.product?.metadata?.wrc_product_id})):Array.isArray(o.items)?o.items:[]).map(i=>{
 const matches=products.filter(p=>i.product_id?String(p.id)===String(i.product_id):p.name===i.name);
 return {name:i.name,quantity:i.quantity,photo:i.photo||(matches.length===1?matches[0].image_url:null),photoSource:i.photo?"At purchase":matches.length===1&&matches[0].image_url?"Current catalog – verify design":null};
 });
 return {id:o.id,customer_name:shipping?.name||o.customer_name,customer_email:o.customer_email,total_amount:o.total_amount,payment_status:session?.payment_status||o.payment_status,verified:!!session,shipping:shipping?.address||null,shipped:session?session.metadata?.wrc_shipped==="yes":null,items,created_at:o.created_at};
 }));
 return reply({orders:result,more:orders.length===10});
 }catch(e){console.error("Owner orders error",e.message);return reply({error:"Unable to load or update orders. Try again."},502);}
}
