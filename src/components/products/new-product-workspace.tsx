'use client';

import { useActionState, useState } from 'react';
import { Link2 } from 'lucide-react';
import { Card, CardBody, CardHeader } from '@/components/ui/card';
import { TextInput } from '@/components/ui/field';
import { FormMessage, SubmitButton, fieldError } from '@/components/forms/form-status';
import { ProductForm, type BrandOption, type ProductFormValues } from './product-form';
import { IDLE, type ActionState } from '@/lib/action-state';
import type { ImportedDraft } from '@/server/actions/products';

/**
 * The "paste a link" half of adding a product.
 *
 * It does not save anything. It fills the form below and hands the person the
 * result to check, because every headline the AI later writes for seven
 * platforms is derived from these fields — a wrong scrape saved silently
 * becomes a wrong advert in front of a real audience.
 */
function ProductImporter({
  action,
  brandId,
  onImported,
  disabled,
}: {
  action: (prev: ActionState<ImportedDraft>, formData: FormData) => Promise<ActionState<ImportedDraft>>;
  brandId: string;
  onImported: (draft: ImportedDraft) => void;
  disabled: boolean;
}) {
  const [state, formAction] = useActionState<ActionState<ImportedDraft>, FormData>(async (previous, formData) => {
    const result = await action(previous, formData);
    if (result.ok) onImported(result.data);
    return result;
  }, IDLE as ActionState<ImportedDraft>);

  return (
    <Card>
      <CardHeader
        title="Start from a product link"
        description="Paste the page where this product is already listed and we will read what we can from it."
      />
      <CardBody>
        <form action={formAction} className="space-y-3">
          {/*
            The brand the imported picture is filed under. It follows the
            default rather than the select below, which the person can still
            change before saving: the only effect is which brand's media
            library the photo appears in, and the product attaches it either
            way.
          */}
          <input type="hidden" name="brandId" value={brandId} />

          <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
            <TextInput
              label="Product page URL"
              name="url"
              type="url"
              required
              placeholder="https://shop.example.com/shea-butter-hair-cream"
              error={fieldError(state, 'url')}
              className="flex-1"
            />
            <div className="sm:pt-7">
              <SubmitButton variant="outline" pendingLabel="Reading the page…" disabled={disabled}>
                <Link2 className="size-4" aria-hidden="true" />
                Import
              </SubmitButton>
            </div>
          </div>

          <FormMessage state={state} />

          <p className="text-xs text-ink-500">
            Optional — you can fill the form in by hand instead. Nothing is saved until you press Save product.
          </p>
        </form>
      </CardBody>
    </Card>
  );
}

/**
 * Holds the imported draft between the two forms.
 *
 * The draft lives in memory rather than the URL or a database table: a scraped
 * description runs to a couple of thousand characters, which a query string
 * handles badly, and a draft nobody ever saves should not leave a row behind.
 */
export function NewProductWorkspace({
  importAction,
  createAction,
  brands,
  initialValues,
}: {
  importAction: (prev: ActionState<ImportedDraft>, formData: FormData) => Promise<ActionState<ImportedDraft>>;
  createAction: (prev: ActionState<null>, formData: FormData) => Promise<ActionState<null>>;
  brands: BrandOption[];
  initialValues: ProductFormValues;
}) {
  const [draft, setDraft] = useState<ImportedDraft | null>(null);

  const values: ProductFormValues = draft
    ? {
        ...initialValues,
        name: draft.values.name || initialValues.name,
        description: draft.values.description || initialValues.description,
        price: draft.values.price || initialValues.price,
        // A page that names no currency should keep the brand's, not blank it.
        currency: draft.values.currency || initialValues.currency,
        category: draft.values.category || initialValues.category,
        productUrl: draft.values.productUrl || initialValues.productUrl,
      }
    : initialValues;

  return (
    <div className="space-y-6">
      <ProductImporter
        action={importAction}
        brandId={initialValues.brandId}
        onImported={setDraft}
        disabled={brands.length === 0}
      />

      {/*
        The fields below are uncontrolled, so React keeps the values it first
        rendered with. Remounting on a new import is what lets the imported
        values actually appear in them.
      */}
      <ProductForm
        key={draft?.sourceUrl ?? 'blank'}
        action={createAction}
        submitLabel="Save product"
        brands={brands}
        values={values}
        attachMedia={draft?.media ? [draft.media] : []}
      />
    </div>
  );
}
