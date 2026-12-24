'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { type ActionState, failure, fromError, success } from '@/lib/action-state';
import { AppError } from '@/lib/errors';
import { assertCapability, requireAuth } from '@/server/auth/context';
import { getMedia, uploadMedia } from '@/server/services/media';
import { createProduct, deleteProduct, updateProduct } from '@/server/services/products';
import { importProductFromUrl, normalisePriceForInput } from '@/server/services/product-import';

const productSchema = z.object({
  brandId: z.uuid('Choose a brand.'),
  name: z.string().trim().min(1, 'Give the product a name.').max(200),
  description: z.string().trim().max(5000).optional(),
  productUrl: z.union([z.url('Enter a full URL including https://'), z.literal('')]).optional(),
  price: z.union([z.string().regex(/^\d+(\.\d{1,2})?$/, 'Use a number such as 24.99'), z.literal('')]).optional(),
  currency: z.string().trim().max(3).optional(),
  category: z.string().trim().max(120).optional(),
  targetAudience: z.string().trim().max(500).optional(),
  callToAction: z.string().trim().max(120).optional(),
  benefits: z.string().max(2000).optional(),
  features: z.string().max(2000).optional(),
  keywords: z.string().max(1000).optional(),
});

function fieldErrors(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of error.issues) {
    const key = issue.path[0];
    if (typeof key === 'string' && !out[key]) out[key] = issue.message;
  }
  return out;
}

/** Newline- or comma-separated textareas become clean string arrays. */
function toList(raw: string | undefined, max: number): string[] {
  if (!raw) return [];
  return raw
    .split(/[\n,]/)
    .map((value) => value.trim())
    .filter(Boolean)
    .slice(0, max);
}

/**
 * Files are uploaded in the same action as the product so a half-created
 * product with no images is impossible from the UI.
 *
 * Two shapes arrive here. `files` carries raw bytes through the action, which
 * is the development path and works wherever request bodies are not capped.
 * `mediaAssetIds` names assets the browser already uploaded straight to
 * storage, which is how this works on a serverless host. Either way the
 * product ends up holding media IDs.
 */
async function uploadFiles(
  ctx: Awaited<ReturnType<typeof requireAuth>>,
  formData: FormData,
  brandId: string,
): Promise<string[]> {
  const files = formData.getAll('files').filter((entry): entry is File => entry instanceof File && entry.size > 0);
  const ids: string[] = [];

  for (const file of files.slice(0, 10)) {
    const record = await uploadMedia(ctx, {
      buffer: Buffer.from(await file.arrayBuffer()),
      filename: file.name,
      brandId,
    });
    ids.push(record.id);
  }

  const staged = formData
    .getAll('mediaAssetIds')
    .filter((entry): entry is string => typeof entry === 'string' && entry !== '');

  for (const id of staged.slice(0, 10)) {
    // getMedia scopes the lookup to the caller's organisation, so an ID
    // belonging to another tenant fails here rather than being attached.
    const record = await getMedia(ctx, id);
    ids.push(record.id);
  }

  return ids;
}

/**
 * A product drafted from a public page, ready to fill the form with.
 *
 * Deliberately a DRAFT and not a saved product. Everything the AI later writes
 * for seven platforms is derived from these fields, so a wrong scrape would
 * become a wrong advert in front of a real audience. A person confirms the
 * fields first; `missing` tells them where to look.
 */
export type ImportedDraft = {
  values: {
    name: string;
    description: string;
    price: string;
    currency: string;
    category: string;
    productUrl: string;
  };
  /** The imported picture, already stored, or null if the page had none we could fetch. */
  media: { id: string; url: string; kind: string } | null;
  missing: string[];
  sourceUrl: string;
};

const importSchema = z.object({
  url: z.url('Enter a full product URL including https://'),
  brandId: z.uuid('Choose a brand first.'),
});

/**
 * Drafts a product from a URL the customer pasted.
 *
 * The fetch itself is guarded against pointing this server at its own private
 * network — see `url-fetch.ts`. That matters more here than on a managed host:
 * this box also runs PostgreSQL on loopback and two other projects.
 */
export async function importProductAction(
  _prev: ActionState<ImportedDraft>,
  formData: FormData,
): Promise<ActionState<ImportedDraft>> {
  const parsed = importSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) {
    return failure('validation_failed', 'Please correct the highlighted fields.', fieldErrors(parsed.error));
  }

  try {
    const ctx = await requireAuth();
    assertCapability(ctx, 'product:write');

    const imported = await importProductFromUrl(ctx, parsed.data.url, { brandId: parsed.data.brandId });

    let media: ImportedDraft['media'] = null;
    if (imported.mediaAssetId) {
      const asset = await getMedia(ctx, imported.mediaAssetId);
      media = {
        id: asset.id,
        kind: asset.kind,
        url: `/api/media/file/${encodeURIComponent(asset.thumbnailKey ?? asset.storageKey)}`,
      };
    }

    const draft: ImportedDraft = {
      values: {
        name: imported.name ?? '',
        description: imported.description ?? '',
        price: normalisePriceForInput(imported.price),
        currency: (imported.currency ?? '').slice(0, 3).toUpperCase(),
        category: imported.category ?? '',
        productUrl: imported.sourceUrl,
      },
      media,
      missing: imported.missing,
      sourceUrl: imported.sourceUrl,
    };

    const message =
      imported.missing.length > 0
        ? `Imported. Check the details — we could not find: ${imported.missing.join(', ')}.`
        : 'Imported. Check the details before saving.';

    return success(draft, message);
  } catch (error) {
    return fromError(error);
  }
}

export async function createProductAction(_prev: ActionState<null>, formData: FormData): Promise<ActionState<null>> {
  const parsed = productSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) {
    return failure('validation_failed', 'Please correct the highlighted fields.', fieldErrors(parsed.error));
  }

  let productId: string;
  try {
    const ctx = await requireAuth();
    const mediaAssetIds = await uploadFiles(ctx, formData, parsed.data.brandId);

    const product = await createProduct(ctx, {
      brandId: parsed.data.brandId,
      name: parsed.data.name,
      description: parsed.data.description || null,
      productUrl: parsed.data.productUrl || null,
      price: parsed.data.price || null,
      currency: parsed.data.currency || null,
      category: parsed.data.category || null,
      targetAudience: parsed.data.targetAudience || null,
      callToAction: parsed.data.callToAction || null,
      benefits: toList(parsed.data.benefits, 12),
      features: toList(parsed.data.features, 12),
      keywords: toList(parsed.data.keywords, 30),
      mediaAssetIds,
    });
    productId = product.id;
  } catch (error) {
    return fromError(error);
  }

  revalidatePath('/products');
  redirect(`/products/${productId}`);
}

export async function updateProductAction(
  productId: string,
  _prev: ActionState<null>,
  formData: FormData,
): Promise<ActionState<null>> {
  const parsed = productSchema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) {
    return failure('validation_failed', 'Please correct the highlighted fields.', fieldErrors(parsed.error));
  }

  try {
    const ctx = await requireAuth();
    const newMedia = await uploadFiles(ctx, formData, parsed.data.brandId);
    const existing = formData.getAll('existingMedia').map(String);

    await updateProduct(ctx, productId, {
      name: parsed.data.name,
      description: parsed.data.description || null,
      productUrl: parsed.data.productUrl || null,
      price: parsed.data.price || null,
      currency: parsed.data.currency || null,
      category: parsed.data.category || null,
      targetAudience: parsed.data.targetAudience || null,
      callToAction: parsed.data.callToAction || null,
      benefits: toList(parsed.data.benefits, 12),
      features: toList(parsed.data.features, 12),
      keywords: toList(parsed.data.keywords, 30),
      mediaAssetIds: [...existing, ...newMedia],
    });
  } catch (error) {
    return fromError(error);
  }

  revalidatePath(`/products/${productId}`);
  revalidatePath('/products');
  return success(null, 'Product updated.');
}

export async function deleteProductAction(formData: FormData): Promise<void> {
  const productId = String(formData.get('productId') ?? '');
  if (!productId) throw new AppError('validation_failed', 'Missing product.');

  const ctx = await requireAuth();
  await deleteProduct(ctx, productId);
  revalidatePath('/products');
  redirect('/products');
}
