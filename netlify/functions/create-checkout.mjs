import Stripe from "stripe";

export default async (request) => {
  if (request.method !== "POST") {
    return new Response(JSON.stringify({ error: "Method not allowed." }), {
      status: 405,
      headers: { "Content-Type": "application/json", "Allow": "POST" }
    });
  }

  const stripeKey = process.env.STRIPE_SECRET_KEY;
  const supabaseUrl = process.env.SUPABASE_URL;
  const supabaseKey = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!stripeKey || !supabaseUrl || !supabaseKey) {
    console.error("Checkout configuration is missing STRIPE_SECRET_KEY, SUPABASE_URL, or SUPABASE_SECRET_KEY.");
    return Response.json({ error: "Checkout is temporarily unavailable. Please contact the store." }, { status: 503 });
  }

  try {
    const body = await request.json();
    if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 20) {
      return Response.json({ error: "Your cart is empty or invalid." }, { status: 400 });
    }

    const requested = body.items.map((item) => {
      const id = String(item.id ?? "");
      // Accept the cart's original quantity field (qty) and the API alias.
      const quantity = Number(item.quantity ?? item.qty);
      const validId = /^[a-zA-Z0-9_-]{1,160}$/.test(id);
      if (!validId || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
        throw new Error("One or more cart items are invalid.");
      }
      return {
        id,
        quantity,
        name: String(item.name ?? "").trim()
      };
    });

    const ids = [...new Set(requested.filter(item => !item.id.startsWith("wrcLS_")).map((item) => item.id))];
    const query = new URLSearchParams({
      select: "id,name,price,available,image_url",
      id: `in.(${ids.join(",")})`,
      available: "eq.true"
    });
    const productResponse = ids.length ? await fetch(
      `${supabaseUrl.endsWith("/") ? supabaseUrl.slice(0, -1) : supabaseUrl}/rest/v1/products?${query.toString()}`,
      {
        headers: {
          apikey: supabaseKey,
          Authorization: `Bearer ${supabaseKey}`,
          Accept: "application/json"
        }
      }
    ) : null;

    if (productResponse && !productResponse.ok) {
      console.error("Supabase product lookup failed:", productResponse.status, await productResponse.text());
      throw new Error("Unable to verify cart products.");
    }

    const productRows = productResponse ? await productResponse.json() : [];
    const productMap = new Map(productRows.map((product) => [String(product.id), product]));

    // Preserve the original fixed-price storefront items even if they were
    // never entered as rows in the Supabase dashboard catalog.
    const originalFixedProducts = {
      "4": { name: "Laser-Engraved RFID Wallets", price: 60 },
      "5": { name: "Slate Coasters", price: 20 },
      "6": { name: "Small Slate Charcuterie Boards", price: 25 },
      "7": { name: "Large Slate Charcuterie Boards", price: 50 }
    };
    const originalFixedProductsByName = new Map(
      Object.values(originalFixedProducts).map((product) => [product.name.toLowerCase(), product])
    );

    const customWoods = ['Ambrosia Maple', 'Maple', 'Walnut', 'Cherry', 'Sapele'];
    const customColors = ['Blue', 'Red', 'Green', 'Purple', 'Gold', 'Black', 'White', 'Turquoise', 'Custom'];
    const line_items = requested.map(({ id, quantity, name }) => {
      if (id.startsWith("wrcLS_")) {
        const match = /^wrcLS_(\d{2,5})_([0-4])_([0-8])_([0-9a-f]{0,120})$/.exec(id);
        if (!match) throw new Error("Invalid custom cart item.");
        const diameter = Number(match[1]), wood = customWoods[Number(match[2])], colorIndex = Number(match[3]);
        if ((! [12,14,16,18,20,22,24].includes(diameter) && diameter <= 24) || diameter > 99999 || match[4].length % 2 || (colorIndex !== 8 && match[4])) throw new Error("Invalid custom cart options.");
        const color = colorIndex === 8 ? Buffer.from(match[4], "hex").toString("utf8").trim() : customColors[colorIndex];
        if (!color || color.length > 40 || /[\x00-\x1f\x7f]/.test(color)) throw new Error("Invalid custom cart color.");
        return { quantity, price_data: { currency: "usd", unit_amount: diameter * 1000, product_data: { name: `Custom Fractal Burned Lazy Susan — ${diameter} inch / ${wood} / ${color}`, description: "Made to order; allow 2–4 weeks before shipping.", images: [new URL("/custom-lazy-susan.webp", request.url).href] } } };
      }
      const product = productMap.get(id) ||
        originalFixedProducts[id] ||
        originalFixedProductsByName.get(name.toLowerCase());
      const amount = Math.round(Number(product?.price) * 100);
      if (!product || !Number.isSafeInteger(amount) || amount < 50 || amount > 99999999) {
        throw new Error("A cart item is no longer available for online payment. Custom-quote products must be requested separately.");
      }
      return {
        quantity,
        price_data: {
          currency: "usd",
          unit_amount: amount,
          product_data: { name: product.name, ...(product.id ? { metadata: { wrc_product_id: String(product.id) } } : {}), ...(typeof product.image_url === "string" && /^https:\/\//i.test(product.image_url) && product.image_url.length <= 2048 ? { images: [product.image_url] } : {}) }
        }
      };
    });

    const stripe = new Stripe(stripeKey);
    const origin = new URL(request.url).origin;
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items,
      automatic_tax: { enabled: true },
      billing_address_collection: "required",
      shipping_address_collection: { allowed_countries: ["US"] },
      phone_number_collection: { enabled: true },
      success_url: `${origin}/?payment=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/?payment=cancelled`
    });

    return Response.json(
      { url: session.url },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    console.error("Checkout error:", error.message);
    const invalid = /cart|available|verify/i.test(error.message);
    return Response.json(
      { error: invalid ? error.message : "Unable to start checkout. Please try again or contact the store." },
      { status: invalid ? 400 : 502 }
    );
  }
};