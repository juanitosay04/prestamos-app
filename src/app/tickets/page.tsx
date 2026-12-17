import { SidebarServer as Sidebar } from "@/components/layout/SidebarServer"
import { Header } from "@/components/layout/Header"
import { getSession } from "@/lib/session"
import { redirect } from "next/navigation"
import { getTickets } from "@/app/actions/ticket"
import { prisma } from "@/lib/prisma"
import { TicketsClient } from "./TicketsClient"

export const dynamic = "force-dynamic"

export default async function TicketsPage({
  searchParams,
}: {
  searchParams: Promise<{ id?: string; new?: string }>
}) {
  const session = await getSession()
  if (!session) redirect("/login")
  if (session.role === "INVESTOR") redirect("/portal")

  const { id: initialTicketId, new: openNewParam } = await searchParams

  const [tickets, loans] = await Promise.all([
    getTickets(),
    prisma.loan.findMany({
      where: { deletedAt: null },
      select: {
        id: true,
        status: true,
        principalAmount: true,
        client: { select: { firstName: true, lastName: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 100,
    }),
  ])

  const loanOptions = loans.map((l) => ({
    id: l.id,
    ref: l.id.slice(-6).toUpperCase(),
    clientName: `${l.client.firstName} ${l.client.lastName}`.trim(),
    status: l.status,
    principalPesos: Math.round(l.principalAmount / 100),
  }))

  return (
    <div className="flex h-screen overflow-hidden bg-[#07090E]">
      <Sidebar />
      <div className="flex-1 flex flex-col relative overflow-hidden">
        <div className="absolute top-[-10%] right-[-10%] w-[40%] h-[40%] rounded-full bg-indigo-600/8 blur-[120px] pointer-events-none" />
        <div className="absolute bottom-[-10%] left-[-10%] w-[35%] h-[35%] rounded-full bg-blue-600/6 blur-[120px] pointer-events-none" />

        <Header />

        <main className="flex-1 overflow-y-auto p-4 sm:p-8 relative z-0">
          <div className="max-w-7xl mx-auto">
            <TicketsClient
              initialTickets={tickets}
              loanOptions={loanOptions}
              currentUser={{
                id: session.userId,
                name: session.name || session.email,
                role: session.role,
              }}
              initialSelectedId={initialTicketId || null}
              openNewOnLoad={openNewParam === "1"}
            />
          </div>
        </main>
      </div>
    </div>
  )
}
