// Minimal types for @paystack/inline-js, which ships without declarations.
declare module '@paystack/inline-js' {
  interface NewTransactionOptions {
    key: string;
    email: string;
    amount: number;
    currency?: string;
    reference?: string;
    channels?: string[];
    metadata?: Record<string, unknown>;
    onSuccess?: (transaction: { id: number; reference: string; message: string }) => void;
    onCancel?: () => void;
    onLoad?: (transaction: { id: number; customer: unknown; accessCode: string }) => void;
    onError?: (error: { message: string }) => void;
  }
  export default class PaystackPop {
    newTransaction(options: NewTransactionOptions): unknown;
  }
}
