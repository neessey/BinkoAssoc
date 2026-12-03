// Tâche planifiée (Vercel Cron, voir vercel.json) : import quotidien des biens
// depuis l'application de gestion. Vercel appelle cette route avec l'en-tête
// "Authorization: Bearer <CRON_SECRET>" ; tout autre appel est refusé.
import { timingSafeEqual } from "node:crypto"
import { NextResponse, type NextRequest } from "next/server"
import { syncGestion } from "@/lib/server/gestion"

export const dynamic = "force-dynamic"
export const maxDuration = 60

function authorized(req: NextRequest): boolean {
    const secret = process.env.CRON_SECRET
    if (!secret || secret.length < 16) return false
    const expected = Buffer.from(`Bearer ${secret}`)
    const received = Buffer.from(req.headers.get("authorization") ?? "")
    return received.length === expected.length && timingSafeEqual(received, expected)
}

export async function GET(req: NextRequest) {
    if (!authorized(req)) {
        return NextResponse.json({ error: "Non autorisé" }, { status: 401 })
    }
    const result = await syncGestion()
    return NextResponse.json(result, { status: result.ok ? 200 : 502 })
}
