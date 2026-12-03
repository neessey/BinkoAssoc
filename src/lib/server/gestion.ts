// Import quotidien des biens depuis l'application de gestion de l'agence.
//
// L'application de gestion expose, via une API protégée par clé, la liste des
// résidences et de leurs appartements LIBRES (JSON). Le site la lit une fois par
// jour (tâche planifiée Vercel) ou à la demande depuis l'admin, et l'enregistre
// dans Firestore : les visiteurs ne sollicitent jamais l'application de gestion.
//
// Règles :
// - un appartement présent dans la liste  → bien "gestion-<appart_id>" visible ;
// - un appartement absent de la liste     → masqué (occupé), photos conservées ;
// - l'import ne modifie QUE les champs venant de l'API (titre, adresse, commune,
//   loyer, pièces, disponibilité) : photos, description et détails saisis dans
//   l'admin ne sont jamais écrasés ;
// - si la réponse est invalide ou vide, rien n'est modifié.
import "server-only"
import { FieldValue, type DocumentSnapshot } from "firebase-admin/firestore"
import { z } from "zod"
import { adminDb } from "@/lib/firebase/admin"
import type { GestionSyncStatus } from "@/types/database"

const STATUS_DOC = "_meta/gestion_sync"
const MAX_BYTES = 5 * 1024 * 1024
const TIMEOUT_MS = 20_000

// ─── Validation de la réponse de l'API ───────────────────────
// Les valeurs arrivent sous forme de chaînes ("150000") : on accepte chaîne ou nombre.
const scalar = z.union([z.string(), z.number()]).transform((v) => String(v).trim())
const externalId = scalar.pipe(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "identifiant invalide"))
const amount = scalar
    .transform((v) => Number(v.replace(/[\s  ]/g, "")))
    .pipe(z.number().finite().min(0).max(1e12))
const pieces = amount.pipe(z.number().int().max(100))
const text = (max: number) =>
    z.union([z.string(), z.number(), z.null(), z.undefined()])
        .transform((v) => (v == null ? "" : String(v).trim().slice(0, max)))

const appartSchema = z.object({
    appart_id: externalId,
    appart_nom: text(120),
    appart_nbre_piece: pieces,
    appart_loyer: amount,
})

const residenceSchema = z.object({
    resid_id: externalId,
    resid_nom: text(200),
    resid_commune: text(120),
    resid_adresse: text(300),
    data_appart: z.array(appartSchema).max(5000).default([]),
})

const feedSchema = z.object({
    data_residence: z.array(residenceSchema).max(2000),
})

export type GestionFeed = z.infer<typeof feedSchema>

export class GestionSyncError extends Error {}

// ─── Lecture de l'API ────────────────────────────────────────
export function gestionConfigured(): boolean {
    return Boolean(process.env.GESTION_API_URL)
}

function assertSafeUrl(raw: string): URL {
    let url: URL
    try {
        url = new URL(raw)
    } catch {
        throw new GestionSyncError("Adresse de l'API invalide (GESTION_API_URL).")
    }
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    if (url.protocol !== "https:" && !(local && process.env.NODE_ENV !== "production")) {
        throw new GestionSyncError("L'API de gestion doit être appelée en HTTPS.")
    }
    return url
}

export async function fetchGestionFeed(): Promise<GestionFeed> {
    const raw = process.env.GESTION_API_URL
    if (!raw) throw new GestionSyncError("API de gestion non configurée (GESTION_API_URL).")
    const url = assertSafeUrl(raw)

    const headers: Record<string, string> = { Accept: "application/json" }
    const key = process.env.GESTION_API_KEY
    if (key) {
        // Nom de l'en-tête configurable : "X-API-Key" par défaut, ou "Authorization" (Bearer).
        const header = process.env.GESTION_API_KEY_HEADER || "X-API-Key"
        headers[header] = header.toLowerCase() === "authorization" ? `Bearer ${key}` : key
    }

    let res: Response
    try {
        res = await fetch(url, {
            headers,
            cache: "no-store",
            redirect: "error", // la clé ne doit jamais partir vers une autre adresse
            signal: AbortSignal.timeout(TIMEOUT_MS),
        })
    } catch (err) {
        throw new GestionSyncError(`API de gestion injoignable (${(err as Error).name}).`)
    }
    if (!res.ok) throw new GestionSyncError(`L'API de gestion a répondu ${res.status}.`)

    const body = await res.text()
    if (body.length > MAX_BYTES) throw new GestionSyncError("Réponse de l'API trop volumineuse.")

    let json: unknown
    try {
        json = JSON.parse(body)
    } catch {
        throw new GestionSyncError("La réponse de l'API n'est pas du JSON valide.")
    }

    const parsed = feedSchema.safeParse(json)
    if (!parsed.success) {
        const issue = parsed.error.issues[0]
        throw new GestionSyncError(
            `Format de la liste inattendu (${issue?.path.join(".") || "racine"} : ${issue?.message ?? "invalide"}).`
        )
    }
    return parsed.data
}

// ─── Mise en forme ───────────────────────────────────────────
const fcfa = (n: number) => `${String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, " ")} FCFA`

function apartmentTitle(nbPieces: number, residence: string) {
    const kind = nbPieces > 0 ? `Appartement ${nbPieces} pièce${nbPieces > 1 ? "s" : ""}` : "Appartement"
    return residence ? `${kind} — ${residence}` : kind
}

// ─── Synchronisation ─────────────────────────────────────────
export interface SyncSummary {
    residences: number
    apartments: number
    added: number
    removed: number
}

/** Écrit les opérations par lots (Firestore limite un lot à 500 écritures). */
async function commitInChunks(ops: Array<(b: FirebaseFirestore.WriteBatch) => void>) {
    const db = adminDb()
    for (let i = 0; i < ops.length; i += 400) {
        const batch = db.batch()
        ops.slice(i, i + 400).forEach((op) => op(batch))
        await batch.commit()
    }
}

export async function applyGestionFeed(feed: GestionFeed): Promise<SyncSummary> {
    const db = adminDb()
    const props = db.collection("properties")
    const resCol = db.collection("residences")

    // Appartements reçus (un identifiant d'appartement ne compte qu'une fois).
    type Apt = { residId: string; residNom: string; commune: string; adresse: string; a: z.infer<typeof appartSchema> }
    const apts = new Map<string, Apt>()
    for (const r of feed.data_residence) {
        for (const a of r.data_appart) {
            if (!apts.has(a.appart_id)) {
                apts.set(a.appart_id, {
                    residId: r.resid_id, residNom: r.resid_nom, commune: r.resid_commune, adresse: r.resid_adresse, a,
                })
            }
        }
    }

    const [existingProps, existingRes] = await Promise.all([
        props.where("source", "==", "gestion").get(),
        resCol.get(),
    ])
    const byId = new Map<string, DocumentSnapshot>(existingProps.docs.map((d) => [d.id, d]))

    // Garde-fou : une liste vide alors que des biens sont en ligne ressemble à une panne
    // côté application de gestion. On ne retire rien automatiquement dans ce cas.
    if (apts.size === 0 && existingProps.docs.some((d) => d.get("in_feed") === true)) {
        throw new GestionSyncError("La liste reçue est vide : aucun bien n'a été retiré par précaution.")
    }

    const ops: Array<(b: FirebaseFirestore.WriteBatch) => void> = []
    const now = FieldValue.serverTimestamp()
    let added = 0
    let removed = 0

    for (const [appartId, { residId, residNom, commune, adresse, a }] of apts) {
        const ref = props.doc(`gestion-${appartId}`)
        const prev = byId.get(ref.id)
        const hidden = prev?.get("hidden") === true

        const fromFeed: Record<string, unknown> = {
            source: "gestion",
            gestion: { resid_id: residId, resid_nom: residNom, appart_id: appartId, appart_nom: a.appart_nom, pieces: a.appart_nbre_piece },
            title: apartmentTitle(a.appart_nbre_piece, residNom),
            location: adresse || commune,
            quartier: commune || null,
            type: "location",
            price: a.appart_loyer,
            price_label: `${fcfa(a.appart_loyer)} / mois`,
            in_feed: true,
            available: !hidden,
            last_seen_at: now,
            updated_at: now,
        }
        if (!prev) {
            added++
            // Valeurs par défaut à la création uniquement, ensuite modifiables dans l'admin.
            // Usage ivoirien : un « 3 pièces » = un salon + 2 chambres.
            Object.assign(fromFeed, {
                description: null, images: [], thumbnail: null, featured: false, hidden: false,
                beds: Math.max(a.appart_nbre_piece - 1, 0), room: a.appart_nbre_piece > 1 ? 1 : 0,
                baths: 0, kitchen: 0, toilet: 0, parking: 0, balcon: 0, area: null,
                city: "Abidjan", country: "Côte d'Ivoire", created_at: now,
            })
        } else if (prev.get("in_feed") !== true) {
            added++ // de nouveau libre
        }
        ops.push((b) => b.set(ref, fromFeed, { merge: true }))
    }

    // Appartements qui ne sont plus dans la liste : occupés → masqués (rien n'est supprimé).
    for (const d of existingProps.docs) {
        const appartId = d.id.replace(/^gestion-/, "")
        if (!apts.has(appartId) && d.get("in_feed") === true) {
            removed++
            ops.push((b) => b.update(d.ref, { in_feed: false, available: false, updated_at: now }))
        }
    }

    // Résidences
    const seenRes = new Set<string>()
    for (const r of feed.data_residence) {
        if (seenRes.has(r.resid_id)) continue
        seenRes.add(r.resid_id)
        const ref = resCol.doc(r.resid_id)
        const exists = existingRes.docs.some((d) => d.id === ref.id)
        const data: Record<string, unknown> = {
            nom: r.resid_nom, commune: r.resid_commune, adresse: r.resid_adresse,
            in_feed: true, appart_count: r.data_appart.length, last_seen_at: now, updated_at: now,
        }
        if (!exists) Object.assign(data, { description: null, images: [], thumbnail: null, created_at: now })
        ops.push((b) => b.set(ref, data, { merge: true }))
    }
    for (const d of existingRes.docs) {
        if (!seenRes.has(d.id) && d.get("in_feed") === true) {
            ops.push((b) => b.update(d.ref, { in_feed: false, appart_count: 0, updated_at: now }))
        }
    }

    await commitInChunks(ops)
    return { residences: seenRes.size, apartments: apts.size, added, removed }
}

/** Lit l'API, applique la liste et enregistre le résultat (succès ou erreur). */
export async function syncGestion(): Promise<{ ok: true; summary: SyncSummary } | { ok: false; error: string }> {
    const status = adminDb().doc(STATUS_DOC)
    try {
        const summary = await applyGestionFeed(await fetchGestionFeed())
        await status.set({
            ok: true, at: FieldValue.serverTimestamp(), last_success_at: FieldValue.serverTimestamp(),
            ...summary, error: null,
        }, { merge: true })
        return { ok: true, summary }
    } catch (err) {
        // Message lisible pour l'admin ; les erreurs techniques inattendues restent génériques.
        const error = err instanceof GestionSyncError ? err.message : "Erreur interne pendant l'import."
        console.error("syncGestion:", (err as Error).message)
        await status.set({ ok: false, at: FieldValue.serverTimestamp(), error }, { merge: true }).catch(() => {})
        return { ok: false, error }
    }
}

export async function readGestionStatus(): Promise<GestionSyncStatus> {
    const snap = await adminDb().doc(STATUS_DOC).get()
    const d = snap.data() ?? {}
    const iso = (v: unknown) => (v && typeof (v as { toDate?: () => Date }).toDate === "function"
        ? (v as { toDate: () => Date }).toDate().toISOString() : null)
    return {
        configured: gestionConfigured(),
        ok: typeof d.ok === "boolean" ? d.ok : null,
        at: iso(d.at),
        last_success_at: iso(d.last_success_at),
        residences: Number(d.residences) || 0,
        apartments: Number(d.apartments) || 0,
        added: Number(d.added) || 0,
        removed: Number(d.removed) || 0,
        error: typeof d.error === "string" ? d.error : null,
    }
}
