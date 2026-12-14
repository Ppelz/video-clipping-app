/**
 * A stand-in for the parts of Paystack's API that billing uses, shaped from Paystack's
 * documentation. It is the only "Paystack" these tests talk to: nothing here proves the real
 * service behaves the same way. Run by the tests, and by hand for the browser run:
 *
 *   node --experimental-strip-types test/support/paystack-stub.ts 18921
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import { pathToFileURL } from "node:url";

export interface StubCall {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

export interface PaystackStub {
  url: string;
  calls: StubCall[];
  /** What GET /transaction/verify/:reference answers, by reference. */
  transactions: Map<string, Record<string, unknown>>;
  /** Paths (and the status to answer with) that should fail, to test error handling. */
  failures: Map<string, number>;
  close(): Promise<void>;
}

const SECRET = "sk_test_stub";

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? (JSON.parse(text) as Record<string, unknown>) : null;
}

export function startPaystackStub(port: number): Promise<PaystackStub> {
  const calls: StubCall[] = [];
  const transactions = new Map<string, Record<string, unknown>>();
  const failures = new Map<string, number>();
  const checkouts = new Map<
    string,
    { amount: number; email: string; plan: unknown; callback: string }
  >();
  let subscriptions = 0;

  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://stub");
      const send = (status: number, body: unknown) => {
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(body));
      };
      // The hosted payment page a person is sent to. A browser cannot send the API key, so this is
      // answered before the key check. "Pay" completes the transaction and returns to the
      // callback, as Paystack does; "Decline" does the same with a failed payment.
      const page = /^\/pay\/([^/]+)(\/(success|failed))?$/.exec(url.pathname);
      if (request.method === "GET" && page) {
        const reference = decodeURIComponent(page[1]!);
        const started = checkouts.get(reference);
        if (!started) {
          response.writeHead(404, { "Content-Type": "text/plain" });
          return void response.end("Unknown reference");
        }
        if (page[3]) {
          const ok = page[3] === "success";
          transactions.set(reference, {
            id: Math.floor(Math.random() * 1e9),
            reference,
            status: ok ? "success" : "failed",
            gateway_response: ok ? "Successful" : "Declined by the bank",
            amount: started.amount,
            currency: "NGN",
            channel: "card",
            paid_at: new Date().toISOString(),
            plan: started.plan,
            customer: { customer_code: "CUS_stub", email: started.email },
            authorization: { authorization_code: "AUTH_stub", reusable: true, channel: "card" },
          });
          response.writeHead(302, { Location: started.callback });
          return void response.end();
        }
        response.writeHead(200, { "Content-Type": "text/html" });
        return void response.end(
          `<!doctype html><title>Stand-in checkout</title><h1>Stand-in checkout</h1>` +
            `<p>${started.email} pays ${started.amount / 100} NGN</p>` +
            `<a id="pay" href="/pay/${reference}/success">Pay</a> ` +
            `<a id="decline" href="/pay/${reference}/failed">Decline</a>`,
        );
      }
      if (request.headers.authorization !== `Bearer ${SECRET}`) {
        return send(401, { status: false, message: "Invalid key" });
      }
      const body = await readBody(request);
      const method = request.method ?? "GET";
      calls.push({ method, path: url.pathname, body });
      const failure = failures.get(`${method} ${url.pathname}`);
      if (failure) return send(failure, { status: false, message: `Stub failure ${failure}` });

      if (method === "POST" && url.pathname === "/transaction/initialize") {
        const reference = String(body?.reference);
        checkouts.set(reference, {
          amount: Number(body?.amount),
          email: String(body?.email),
          plan: body?.plan,
          callback: String(body?.callback_url),
        });
        return send(200, {
          status: true,
          message: "Authorization URL created",
          data: {
            authorization_url: `http://127.0.0.1:${port}/pay/${reference}`,
            access_code: "ac_stub",
            reference,
          },
        });
      }
      const verify = /^\/transaction\/verify\/(.+)$/.exec(url.pathname);
      if (method === "GET" && verify) {
        const known = transactions.get(decodeURIComponent(verify[1]!));
        if (!known) return send(404, { status: false, message: "Transaction reference not found" });
        return send(200, { status: true, message: "Verification successful", data: known });
      }
      if (method === "POST" && url.pathname === "/subscription") {
        subscriptions += 1;
        return send(200, {
          status: true,
          message: "Subscription successfully created",
          data: {
            subscription_code: `SUB_stub${subscriptions}`,
            email_token: `token${subscriptions}`,
            status: "active",
            next_payment_date: body?.start_date ?? null,
            plan: body?.plan,
            customer: { email: String(body?.customer) },
          },
        });
      }
      if (method === "POST" && /^\/subscription\/(disable|enable)$/.test(url.pathname)) {
        return send(200, { status: true, message: "Subscription changed" });
      }
      if (method === "GET" && /^\/subscription\/[^/]+\/manage\/link\/$/.test(url.pathname)) {
        return send(200, { status: true, data: { link: `http://127.0.0.1:${port}/manage/card` } });
      }
      if (method === "POST" && url.pathname === "/plan") {
        return send(200, { status: true, data: { plan_code: `PLN_stub${body?.amount}` } });
      }
      if (method === "PUT" && url.pathname.startsWith("/plan/")) {
        return send(200, { status: true, message: "Plan updated" });
      }
      return send(404, { status: false, message: `Stub has no ${method} ${url.pathname}` });
    })().catch((error: unknown) => {
      response.writeHead(500);
      response.end(String(error));
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () =>
      resolve({
        url: `http://127.0.0.1:${port}`,
        calls,
        transactions,
        failures,
        close: () => new Promise((done) => server.close(() => done())),
      }),
    );
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stub = await startPaystackStub(Number(process.argv[2] ?? 18921));
  console.log(`Stand-in Paystack on ${stub.url}`);
}
