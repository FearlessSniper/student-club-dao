import ProposalDetail from "@/components/ProposalDetail";

export const metadata = { title: "Proposal · Student Club DAO" };

export default async function ProposalPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ProposalDetail id={id} />;
}
