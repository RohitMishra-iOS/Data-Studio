// Seeds a MongoDB with sample data in the DM platform's layout, for trying DM Data Studio without
// production data: 14 daily GA4-shaped event collections (`analytics_<app>.events_YYYYMMDD`) for two
// apps, install profiles, push devices and a view.
//   MONGODB_URI=mongodb://127.0.0.1:27017 MONGODB_DB=dm_studio_demo node scripts/seed.mjs [days] [--v2]
// --v2 then converts the rows to the fixed-key, text-value layout (scripts/convert-events.mjs).
// Drops and rewrites only the collections it creates, in the database it is pointed at.
import { MongoClient, Int32, Long, Double } from "mongodb";

const uri = process.env.MONGODB_URI ?? "mongodb://127.0.0.1:27017";
const dbName = process.env.MONGODB_DB ?? "dm_studio_demo";
const DAYS = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a)) ?? 14);
const APPS = ["dmart-ready", "dmart-ready-ios"];

let seed = 42;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (a) => a[Math.floor(rand() * a.length)];
const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));

const PRODUCTS = [
  ["SKU_1001", "Diwali Dry Fruits Box", "Gifts", "DMart", 499],
  ["SKU_1002", "Kaju Katli 500g", "Sweets", "Haldiram's", 420],
  ["SKU_1003", "Diya Set (12)", "Decor", "DMart", 199],
  ["SKU_1004", "Basmati Rice 5kg", "Grocery", "India Gate", 649],
  ["SKU_1005", "Sunflower Oil 1L", "Grocery", "Fortune", 155],
  ["SKU_1006", "Rangoli Colours", "Decor", "DMart", 99],
  ["SKU_1007", "Chocolate Gift Pack", "Gifts", "Cadbury", 350],
  ["SKU_1008", "Toor Dal 1kg", "Grocery", "Tata Sampann", 189],
];
const SCREENS = [["Home", "ViewController"], ["ProductDetail", "ProductDetailViewController"], ["Cart", "CartViewController"], ["Checkout", "CheckoutViewController"]];
const IOS_DEVICES = [["Apple", "iPhone 15 Pro Max", "iPhone16,2"], ["Apple", "iPhone 14", "iPhone14,7"], ["Apple", "iPhone 13", "iPhone14,5"]];
const ANDROID_DEVICES = [["Samsung", "Galaxy S23", "SM-S911B"], ["Xiaomi", "Redmi Note 13", "23090RA98I"], ["OnePlus", "Nord CE 3", "CPH2569"]];
const CITIES = [["Asia", "Southern Asia", "India", "Maharashtra", "Mumbai"], ["Asia", "Southern Asia", "India", "Karnataka", "Bengaluru"], ["Asia", "Southern Asia", "India", "Delhi", "New Delhi"], ["Asia", "Southern Asia", "India", "Telangana", "Hyderabad"]];
const USD = 0.012;

// GA4 typed value: exactly one of the four fields is set.
const value = (v) => ({
  string_value: typeof v === "string" ? v : null,
  int_value: typeof v === "bigint" || (typeof v === "number" && Number.isInteger(v) && !(v instanceof Double)) ? Long.fromNumber(Number(v)) : null,
  float_value: null,
  double_value: v instanceof Double ? v : null,
});
const params = (o) => Object.entries(o).filter(([, v]) => v !== undefined && v !== null).map(([key, v]) => ({ key, value: value(v) }));

function makeItem([id, name, category, brand, price], quantity, index, listId = "diwali_specials", listName = "Diwali Specials", purchase = false) {
  return {
    item_id: id, item_name: name, item_brand: brand, item_variant: null,
    item_category: category, item_category2: null, item_category3: null, item_category4: null, item_category5: null,
    price_in_usd: new Double(price * USD), price: new Double(price), quantity: Long.fromNumber(quantity),
    item_revenue_in_usd: purchase ? new Double(price * quantity * USD) : null, item_revenue: purchase ? new Double(price * quantity) : null,
    item_refund_in_usd: null, item_refund: null,
    coupon: rand() < 0.2 ? "DIWALI10" : null, affiliation: null, location_id: null,
    item_list_id: listId, item_list_name: listName, item_list_index: index == null ? null : String(index),
    promotion_id: null, promotion_name: null, creative_name: null, creative_slot: null,
    item_params: params({ discount_percent: new Double(pick([0, 5, 10, 15])) }),
  };
}

function ymd(d) {
  const ist = new Date(d.getTime() + 5.5 * 3600_000);
  return ist.toISOString().slice(0, 10).replaceAll("-", "");
}

async function main() {
  const client = await new MongoClient(uri).connect();
  const db = client.db(dbName);
  const now = Date.now();
  const total = { events: 0, collections: 0 };

  for (const app of APPS) {
    const prefix = `analytics_${app}.`;
    for (const c of await db.listCollections({ name: { $regex: `^${prefix.replace(".", "\\.")}` } }).toArray()) await db.collection(c.name).drop();
    const users = Array.from({ length: app === "dmart-ready" ? 70 : 30 }, (_, i) => {
      const ios = app === "dmart-ready-ios" || rand() < 0.55;
      const [brand, model, hw] = pick(ios ? IOS_DEVICES : ANDROID_DEVICES);
      return {
        pseudo: `${ios ? "ios" : "and"}-${app.length}-${i.toString(36)}-${int(1000, 9999)}`,
        id: rand() < 0.4 ? `user_${int(100, 999)}` : null,
        platform: ios ? "IOS" : "ANDROID",
        device: { brand, model, hw, os: ios ? "iOS" : "Android", osv: ios ? pick(["iOS 18.1", "iOS 17.6", "iOS 18.0"]) : pick(["Android 14", "Android 13"]) },
        geo: pick(CITIES),
        firstDay: int(0, DAYS - 1),
        source: ios ? pick(["com.apple.AppStore", "com.apple.TestFlight", "xcode"]) : pick(["com.android.vending", "adb"]),
        sessions: 0,
        ltv: 0,
        membership: pick(["gold", "silver", null]),
      };
    });

    for (let day = DAYS - 1; day >= 0; day--) {
      const date = new Date(now - day * 86400_000);
      const table = `${prefix}events_${ymd(date)}`;
      const rows = [];
      const dayStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) - 5.5 * 3600_000;
      for (const u of users) {
        const age = DAYS - 1 - day; // days since the first seeded day
        if (age < u.firstDay || rand() < 0.35) continue;
        const sessions = int(1, 2);
        for (let s = 0; s < sessions; s++) {
          u.sessions++;
          let t = (dayStart + int(8, 22) * 3600_000 + int(0, 3599) * 1000) * 1000;
          const sessionId = Math.floor(t / 1e6);
          const base = (name, extra = {}, screen = SCREENS[0], items = [], ecommerce = null, valueAmount = null) => {
            t += int(2, 40) * 1_000_000;
            const [continent, sub, country, region, city] = u.geo;
            return {
              event_date: ymd(new Date(t / 1000)), event_timestamp: Long.fromNumber(t), event_name: name,
              event_params: params({
                ga_session_id: sessionId, ga_session_number: u.sessions, engaged_session_event: 1,
                DM_screen: screen[0], DM_screen_class: screen[1], DM_screen_id: -int(1000, 9999),
                DM_event_origin: ["first_open", "session_start", "screen_view", "user_engagement", "app_remove"].includes(name) ? "auto" : "app",
                ...extra,
              }),
              event_previous_timestamp: null,
              event_value_in_usd: valueAmount == null ? null : new Double(valueAmount * USD),
              event_bundle_sequence_id: Long.fromNumber(int(1, 500)),
              event_server_timestamp_offset: Long.fromNumber(int(500, 9000)),
              user_id: u.id, user_pseudo_id: u.pseudo,
              privacy_info: { analytics_storage: null, ads_storage: null, uses_transient_token: null },
              user_properties: u.membership ? [{ key: "membership", value: { ...value(u.membership), set_timestamp_micros: Long.fromNumber(t - 1000) } }] : [],
              user_first_touch_timestamp: Long.fromNumber((dayStart - (age - u.firstDay) * 86400_000) * 1000),
              user_ltv: { revenue: new Double(u.ltv), currency: "INR" },
              device: {
                category: "mobile", mobile_brand_name: u.device.brand, mobile_model_name: u.device.model, mobile_marketing_name: u.device.model,
                mobile_os_hardware_model: u.device.hw, operating_system: u.device.os, operating_system_version: u.device.osv,
                vendor_id: u.platform === "IOS" ? `6F1C${u.pseudo.slice(-4)}-0000-4A5B-9C8D-1234567890AB` : null, advertising_id: null,
                language: "en-in", is_limited_ad_tracking: "No", time_zone_offset_seconds: Long.fromNumber(19800),
                browser: null, browser_version: null, web_info: null,
              },
              geo: { continent, sub_continent: sub, country, region, city, metro: null },
              app_info: { id: u.platform === "IOS" ? "in.rohit.ProductCardAnimation" : "in.rohit.productcardanimation", version: pick(["1.0", "1.1"]), install_store: null, DM_app_id: app, install_source: u.source },
              traffic_source: { name: "(direct)", medium: "(none)", source: "(direct)" },
              stream_id: `${app}:${u.platform.toLowerCase()}`, platform: u.platform, event_dimensions: null,
              ecommerce: ecommerce ?? {
                total_item_quantity: items.length ? Long.fromNumber(items.reduce((a, i) => a + Number(i.quantity), 0)) : null,
                purchase_revenue_in_usd: null, purchase_revenue: null, refund_value_in_usd: null, refund_value: null,
                shipping_value_in_usd: null, shipping_value: null, tax_value_in_usd: null, tax_value: null,
                unique_items: items.length ? Long.fromNumber(new Set(items.map((i) => i.item_id)).size) : null, transaction_id: null,
              },
              items,
              collected_traffic_source: null, is_active_user: true,
              batch_event_index: Long.fromNumber(rows.length % 20), batch_page_id: null, batch_ordering_id: null,
              session_traffic_source_last_click: null, publisher: null,
            };
          };
          if (age === u.firstDay && s === 0) rows.push(base("first_open", { first_open_time: Math.floor(t / 1000) }));
          rows.push(base("session_start"));
          rows.push(base("screen_view", {}, SCREENS[0]));
          const list = PRODUCTS.map((p, i) => makeItem(p, 1, i));
          rows.push(base("view_item_list", { item_list_id: "diwali_specials", item_list_name: "Diwali Specials" }, SCREENS[0], list));
          const product = pick(PRODUCTS);
          if (rand() < 0.7) {
            rows.push(base("select_item", {}, SCREENS[0], [makeItem(product, 1, PRODUCTS.indexOf(product))]));
            rows.push(base("screen_view", {}, SCREENS[1]));
            rows.push(base("view_item", { currency: "INR", value: new Double(product[4]) }, SCREENS[1], [makeItem(product, 1, null)], null, product[4]));
            if (rand() < 0.55) {
              const q = int(1, 3);
              rows.push(base("add_to_cart", { currency: "INR", value: new Double(product[4] * q) }, SCREENS[1], [makeItem(product, q, null)], null, product[4] * q));
              if (rand() < 0.45) {
                rows.push(base("screen_view", {}, SCREENS[3]));
                rows.push(base("begin_checkout", { currency: "INR", value: new Double(product[4] * q) }, SCREENS[3], [makeItem(product, q, null)], null, product[4] * q));
                const revenue = product[4] * q;
                u.ltv += revenue;
                const tx = `T${int(100000, 999999)}`;
                rows.push(base("purchase", { currency: "INR", value: new Double(revenue), transaction_id: tx, shipping: new Double(40), tax: new Double(revenue * 0.05) }, SCREENS[3],
                  [makeItem(product, q, null, "diwali_specials", "Diwali Specials", true)],
                  {
                    total_item_quantity: Long.fromNumber(q), purchase_revenue_in_usd: new Double(revenue * USD), purchase_revenue: new Double(revenue),
                    refund_value_in_usd: null, refund_value: null, shipping_value_in_usd: new Double(40 * USD), shipping_value: new Double(40),
                    tax_value_in_usd: new Double(revenue * 0.05 * USD), tax_value: new Double(revenue * 0.05), unique_items: Long.fromNumber(1), transaction_id: tx,
                  }, revenue));
              }
            }
          }
          rows.push(base("user_engagement", { engagement_time_msec: int(5_000, 240_000) }));
        }
        if (day === int(0, 6) && rand() < 0.08) rows.push({ ...rows[rows.length - 1], event_name: "app_remove", event_params: params({ DM_event_origin: "auto", detected_by: pick(["apns", "fcm", "reinstall"]) }), items: [] });
      }
      if (rows.length) {
        await db.collection(table).insertMany(rows);
        await db.collection(table).createIndexes([{ key: { event_name: 1 } }, { key: { user_pseudo_id: 1, event_timestamp: 1 } }]);
        total.events += rows.length;
        total.collections++;
      }
    }

    // A logical view: no stored rows, so Studio shows no Preview tab for it (as BigQuery does).
    const latest = `${prefix}events_${ymd(new Date(now))}`;
    await db.createCollection(`${prefix}purchases_today`, {
      viewOn: latest,
      pipeline: [{ $match: { event_name: "purchase" } }, { $project: { _id: 0, event_timestamp: 1, user_pseudo_id: 1, platform: 1, transaction_id: "$ecommerce.transaction_id", revenue: "$ecommerce.purchase_revenue" } }],
    }).catch(() => {});

    // Install profiles (what the server keeps per installation).
    const profiles = db.collection("analytics_users");
    await profiles.deleteMany({ app_id: app });
    await profiles.insertMany(users.map((u) => ({
      app_id: app, installation_id: u.pseudo, user_pseudo_id: u.pseudo, user_id: u.id,
      first_seen_micros: Long.fromNumber((now - (DAYS - u.firstDay) * 86400_000) * 1000),
      last_active_micros: Long.fromNumber((now - int(0, 3) * 86400_000) * 1000),
      context: { platform: u.platform.toLowerCase(), app_version: "1.1", os_version: u.device.osv, device_model: u.device.hw },
      ltv: { revenue: new Double(u.ltv), currency: "INR" },
    })));
  }

  const devices = db.collection("devices");
  await devices.deleteMany({});
  const profiles = await db.collection("analytics_users").find({}).limit(60).toArray();
  await devices.insertMany(profiles.map((p, i) => ({
    _id: `tok_${p.installation_id}`, app_id: p.app_id, installation_id: p.installation_id, platform: p.context.platform,
    apns_token: p.context.platform === "ios" ? `a1b2${i.toString(16).padStart(60, "0")}` : null,
    fcm_token: p.context.platform === "android" ? `fcm:${p.installation_id}` : null,
    topics: rand() < 0.5 ? ["offers"] : [], active: rand() > 0.1, created_at: new Date(now - int(1, 13) * 86400_000), updated_at: new Date(now - int(0, 2) * 86400_000),
  })));

  console.log(`Seeded ${total.events} events in ${total.collections} daily collections, ${profiles.length} devices → ${dbName}`);
  await client.close();
  if (process.argv.includes("--v2")) {
    const { spawnSync } = await import("node:child_process");
    spawnSync(process.execPath, [new URL("./convert-events.mjs", import.meta.url).pathname, "--db", dbName, "--no-backup"], { stdio: "inherit", env: process.env });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
