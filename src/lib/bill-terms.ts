/**
 * The Terms and Conditions printed under every invoice.
 *
 * One wording, shared by the saved-bill page and the bill form's live preview,
 * so the preview a bill is checked against cannot drift from the document the
 * customer is sent. The collection period is the customer's own
 * `payment_term_days` when set, else the organisation default, else 45 days.
 */
export function billPaymentTerms(
  customerTermDays: number | null | undefined,
  organizationTermDays: number | null | undefined,
): string[] {
  const days = customerTermDays ?? organizationTermDays ?? 45
  return [
    `All invoices are payable within ${days} days from the date of invoice.`,
    'Any additional services requested by the client shall be subjected to additional fees.',
    'Both parties agree to keep all information exchanged during the project confidential.',
    'By accepting this invoice, the client agrees to abide by these terms and conditions.',
  ]
}
