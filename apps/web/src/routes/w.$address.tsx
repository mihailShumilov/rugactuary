import { createFileRoute } from "@tanstack/react-router";
import { WalletPage } from "@/components/wallet/wallet-view";

export const Route = createFileRoute("/w/$address")({
  component: function WalletRoute() {
    const { address } = Route.useParams();
    return <WalletPage address={address} />;
  },
});
