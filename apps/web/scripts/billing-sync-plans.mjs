// Creates (or updates) each paid plan at Paystack and saves its plan code in the plans table.
// Safe to run again. Use --dry-run to see what would happen.
//
//   pnpm billing:sync-plans [--dry-run]
//
// A change of price only applies to people who subscribe afterwards: existing subscribers keep
// the amount they signed up for (update_existing_subscriptions is false).
import pg from "pg";

const dryRun = process.argv.includes("--dry-run");

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const base = process.env.PAYSTACK_BASE_URL || "https://api.paystack.co";
const key = required("PAYSTACK_SECRET_KEY");

async function paystack(method, path, body) {
  const response = await fetch(new URL(path, base), {
    method,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const json = await response.json().catch(() => null);
  if (!response.ok || !json?.status) {
    throw new Error(`Paystack ${method} ${path} failed (${response.status}): ${json?.message ?? "no message"}`);
  }
  return json.data;
}

const client = new pg.Client({ connectionString: required("DATABASE_URL") });
await client.connect();
try {
  const { rows } = await client.query(
    `select tier, name, price_minor, currency, interval, paystack_plan_code
       from plans where active and price_minor > 0 order by sort_order`,
  );
  if (rows.length === 0) console.log("No paid plans to sync.");
  for (const plan of rows) {
    if (plan.interval !== "monthly") {
      throw new Error(`${plan.tier}: only the "monthly" interval is supported (got "${plan.interval}").`);
    }
    const label = `${plan.tier} (${plan.name}, ${plan.price_minor} ${plan.currency} minor units)`;
    if (plan.paystack_plan_code) {
      console.log(`${dryRun ? "[dry run] would update" : "updating"} ${label}: ${plan.paystack_plan_code}`);
      if (!dryRun) {
        await paystack("PUT", `/plan/${encodeURIComponent(plan.paystack_plan_code)}`, {
          name: plan.name,
          amount: plan.price_minor,
          update_existing_subscriptions: false,
        });
      }
      continue;
    }
    console.log(`${dryRun ? "[dry run] would create" : "creating"} ${label}`);
    if (dryRun) continue;
    const created = await paystack("POST", "/plan", {
      name: plan.name,
      amount: plan.price_minor,
      interval: "monthly",
      currency: plan.currency,
    });
    await client.query("update plans set paystack_plan_code = $1, updated_at = now() where tier = $2", [
      created.plan_code,
      plan.tier,
    ]);
    console.log(`  saved plan code ${created.plan_code}`);
  }
} finally {
  await client.end();
}
