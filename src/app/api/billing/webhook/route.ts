import { NextResponse } from 'next/server';
import { toPublicError } from '@/lib/errors';
import { logger } from '@/lib/logger';
import { webhookSignatureHeader } from '@/providers/billing';
import { handleBillingWebhook } from '@/server/services/billing';

/**
 * Payment processor webhook.
 *
 * No session applies here — the processor is the caller. The raw body is read
 * unparsed because signature verification is computed over the exact bytes, and
 * nothing in the payload is trusted until that signature checks out.
 */
export async function POST(request: Request): Promise<Response> {
  const payload = await request.text();
  // Each processor names its authentication header differently, so the active
  // adapter decides which one to read rather than assuming Stripe's.
  const signature = request.headers.get(webhookSignatureHeader());

  try {
    await handleBillingWebhook(payload, signature);
    return NextResponse.json({ received: true });
  } catch (error) {
    logger.error('billing.webhook_failed', { error });
    const publicError = toPublicError(error);
    // A 4xx tells the processor not to retry a payload we will never accept.
    return NextResponse.json({ error: publicError }, { status: publicError.code === 'forbidden' ? 400 : 500 });
  }
}
