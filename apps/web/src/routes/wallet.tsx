import { createFileRoute } from "@tanstack/react-router";
import { Card, CardTitle, ModeBanner } from "@/components/token/ui";
import { AddressForm } from "@/components/wallet/address-form";
import { PrivacyLine } from "@/components/wallet/wallet-view";

export const Route = createFileRoute("/wallet")({ component: WalletPage });

function WalletPage() {
  return (
    <>
      <ModeBanner />
      <div className="mx-auto max-w-content px-4 py-8 md:px-6 md:py-12">
        <h1 className="text-xl font-extrabold tracking-tight md:text-2xl">which of my bags might die?</h1>
        <Card shadow="cyan" className="mt-6 max-w-3xl">
          <CardTitle>check a wallet</CardTitle>
          <p className="mt-1 text-sm text-muted">
            we rank the long-tail tokens in a wallet by expected dollar loss, next to the loss if they die. address
            only: nothing is signed.
          </p>
          <div className="mt-4">
            <AddressForm />
          </div>
          <PrivacyLine />
        </Card>
      </div>
    </>
  );
}
