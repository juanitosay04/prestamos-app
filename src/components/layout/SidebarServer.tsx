import { Sidebar } from "./Sidebar"
import { getSession } from "@/lib/session"
import { getOpenTicketsCount } from "@/app/actions/ticket"

export async function SidebarServer() {
  const session = await getSession()
  const openTicketsCount = session?.role === "ADMIN" ? await getOpenTicketsCount() : 0
  return <Sidebar role={session?.role} openTicketsCount={openTicketsCount} />
}
