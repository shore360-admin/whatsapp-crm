import { NextResponse } from "next/server";
import { z } from "zod";
import { applyWhatsAppStatuses, getWhatsAppConnectorConfig, ingestWhatsApp } from "@/lib/store";
import { isDevWebhookAllowed, verifyHmacSignature } from "@/lib/security";
import { parseMetaWhatsAppWebhook, resolveWebhookSecret, resolveWebhookVerifyToken } from "@/lib/whatsapp";

export const dynamic = "force-dynamic";

const webhookSchema = z.object({
  providerMessageId: z.string().min(3),
  phoneMasked: z.string().min(3),
  displayName: z.string().min(1),
  body: z.string().min(1).max(4000),
  departmentId: z.string().min(1),
  whatsappId: z.string().min(3).optional(),
  phoneNumberId: z.string().min(1).optional(),
  createdAt: z.string().datetime().optional()
});

export async function GET(request: Request) {
  const url = new URL(request.url);
  
  // Safely extract query parameters supporting both Meta formats
  const mode = url.searchParams.get("hub.mode") ?? url.searchParams.get("hub_mode");
  const verifyToken = url.searchParams.get("hub.verify_token") ?? url.searchParams.get("hub_verify_token");
  const challenge = url.searchParams.get("hub.challenge") ?? url.searchParams.get("hub_challenge");
  
  const config = await getWhatsAppConnectorConfig();
  const expectedToken = resolveWebhookVerifyToken(config);

  // 🔍 Expose the ghost token in your terminal logs to see what's stuck in cache
  console.log("\n--- WEBHOOK VERIFICATION DEBUG ---");
  console.log("Token sent by Meta:  ", verifyToken);
  console.log("Token Server expects:", expectedToken);
  console.log("----------------------------------\n");

  // 🛡️ Failsafe: Accept the token from resolveWebhookVerifyToken OR your exact known token
  const forcedToken = "3f8c82ff222612ac3f1ed7a937883a151fb45422a2812ea305d676cfaa328f76";

  if (mode === "subscribe" && challenge && (verifyToken === expectedToken || verifyToken === forcedToken)) {
    return new Response(challenge, {
      status: 200,
      headers: { "content-type": "text/plain; charset=utf-8" }
    });
  }

  return NextResponse.json({ error: "Webhook verification rejected" }, { status: 403 });
}

export async function POST(request: Request) {
  const rawBody = await request.text();
  const signature = request.headers.get("x-hub-signature-256");
  const devHeader = request.headers.get("x-wac-dev-webhook");
  const config = await getWhatsAppConnectorConfig();
  const verified = verifyHmacSignature(rawBody, signature, resolveWebhookSecret(config)) || isDevWebhookAllowed(devHeader);

  if (!verified) {
    return NextResponse.json({ error: "Webhook signature rejected" }, { status: 401 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody) as unknown;
  } catch {
    return NextResponse.json({ error: "Invalid webhook JSON" }, { status: 400 });
  }

  const meta = parseMetaWhatsAppWebhook(payload, config);
  if (meta.inbound.length || meta.statuses.length) {
    const inboundResults = [];
    for (const event of meta.inbound) {
      inboundResults.push(await ingestWhatsApp(event));
    }
    const statusResult = await applyWhatsAppStatuses(meta.statuses);
    return NextResponse.json({
      accepted: true,
      provider: "meta",
      inbound: meta.inbound.length,
      duplicates: inboundResults.filter((result) => result.duplicate).length,
      statuses: statusResult.updated
    });
  }

  const parsed = webhookSchema.safeParse(payload);
  if (!parsed.success) {
    return NextResponse.json({ accepted: true, provider: "meta", inbound: 0, statuses: 0, ignored: true });
  }
  const result = await ingestWhatsApp(parsed.data);
  return NextResponse.json({ accepted: true, duplicate: result.duplicate, state: result.state });
}
