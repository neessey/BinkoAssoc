"use server"
// Actions serveur du panel admin. CHAQUE fonction commence par requireAdmin() :
// sans cookie de session valide + rôle admin, rien n'est lu ni modifié.

import { FieldValue } from "firebase-admin/firestore"
import { z } from "zod"
import { adminDb } from "@/lib/firebase/admin"
import { requireAdmin } from "@/lib/server/session"
import { deleteImages, signImageUpload, type UploadSignature } from "@/lib/server/cloudinary"
import { ourPublicId } from "@/lib/cloudinary-url"
import { serializeDoc, toProperty, toResidence } from "@/lib/server/serialize"
import { readGestionStatus, syncGestion, type SyncSummary } from "@/lib/server/gestion"
import { rateLimit } from "@/lib/server/rate-limit"
import { firestoreId, propertySchema } from "@/lib/validation"
import type {
    ContactMessage, Dossier, DossierStatus, GestionSyncStatus, MessageStatus, Property, Residence,
    VisitRequest, VisitStatus,
} from "@/types/database"

type Result = { success: true } | { success: false; error: string }

function fail(scope: string, err: unknown): Result {
    console.error(`${scope}:`, (err as Error).message)
    return { success: false, error: "Opération impossible. Réessayez." }
}

function id(value: unknown): string {
    return firestoreId.parse(value)
}

async function listCollection<T>(name: string): Promise<T[]> {
    await requireAdmin()
    const snap = await adminDb().collection(name).orderBy("created_at", "desc").limit(1000).get()
    return snap.docs.map((d) => serializeDoc<T>(d))
}

// ─── Compteurs (badges du menu) ──────────────────────────────
export async function adminCounts(): Promise<{ messages: number; visits: number }> {
    await requireAdmin()
    const db = adminDb()
    const [m, v] = await Promise.all([
        db.collection("contact_messages").where("status", "==", "nouveau").count().get(),
        db.collection("visit_requests").where("status", "==", "en_attente").count().get(),
    ])
    return { messages: m.data().count, visits: v.data().count }
}

// ─── Biens ───────────────────────────────────────────────────
export async function adminListProperties(): Promise<Property[]> {
    await requireAdmin()
    const snap = await adminDb().collection("properties").orderBy("created_at", "desc").get()
    return snap.docs.map(toProperty)
}

/** Signature d'envoi Cloudinary pour une photo (admin uniquement). */
export async function adminSignImageUpload(): Promise<UploadSignature> {
    await requireAdmin()
    return signImageUpload()
}

export async function adminSaveProperty(propertyId: string | null, input: unknown): Promise<Result> {
    await requireAdmin()
    const parsed = propertySchema.safeParse(input)
    if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? "Formulaire invalide" }

    // Seules les photos de notre compte Cloudinary sont acceptées.
    const cloudName = process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME
    const images = parsed.data.images
    if (images.some((u) => !ourPublicId(u, cloudName))) {
        return { success: false, error: "Une des photos n'a pas été envoyée via le panel." }
    }
    const thumbnail = parsed.data.thumbnail && images.includes(parsed.data.thumbnail)
        ? parsed.data.thumbnail
        : images[0] ?? null
    const data = { ...parsed.data, images, thumbnail }

    try {
        const col = adminDb().collection("properties")
        if (propertyId) {
            const ref = col.doc(id(propertyId))
            const before = await ref.get()
            if (!before.exists) return { success: false, error: "Bien introuvable." }
            if (before.get("source") === "gestion") {
                // Bien importé : titre, adresse, commune, type et loyer viennent de l'application
                // de gestion et seraient écrasés au prochain import. On ne garde que le complément.
                const { title, location, quartier, type, price, price_label, available, ...extra } = data
                void title; void location; void quartier; void type; void price; void price_label
                await ref.update({
                    ...extra,
                    hidden: !available,
                    available: available && before.get("in_feed") === true,
                    updated_at: FieldValue.serverTimestamp(),
                })
            } else {
                await ref.update({ ...data, updated_at: FieldValue.serverTimestamp() })
            }
            // Supprime chez Cloudinary les photos retirées du bien.
            const old = toProperty(before)
            await deleteImages([...old.images, old.thumbnail ?? ""].filter((u) => u && !images.includes(u)))
        } else {
            await col.add({
                ...data,
                city: "Abidjan",
                country: "Côte d'Ivoire",
                created_at: FieldValue.serverTimestamp(),
                updated_at: FieldValue.serverTimestamp(),
            })
        }
        return { success: true }
    } catch (err) {
        return fail("adminSaveProperty", err)
    }
}

export async function adminSetPropertyFlags(
    propertyId: string,
    flags: { available?: boolean; featured?: boolean }
): Promise<Result> {
    await requireAdmin()
    const parsed = z.object({ available: z.boolean().optional(), featured: z.boolean().optional() }).strict().safeParse(flags)
    if (!parsed.success) return { success: false, error: "Valeur invalide" }
    try {
        const ref = adminDb().collection("properties").doc(id(propertyId))
        const update: Record<string, unknown> = { ...parsed.data, updated_at: FieldValue.serverTimestamp() }
        if (parsed.data.available !== undefined) {
            const snap = await ref.get()
            if (snap.get("source") === "gestion") {
                // Un bien importé n'est visible que s'il est libre ET non masqué par l'admin.
                update.hidden = !parsed.data.available
                update.available = parsed.data.available && snap.get("in_feed") === true
            }
        }
        await ref.update(update)
        return { success: true }
    } catch (err) {
        return fail("adminSetPropertyFlags", err)
    }
}

export async function adminDeleteProperty(propertyId: string): Promise<Result> {
    await requireAdmin()
    try {
        const ref = adminDb().collection("properties").doc(id(propertyId))
        const snap = await ref.get()
        if (snap.get("source") === "gestion") {
            return { success: false, error: "Ce bien vient de l'application de gestion : masquez-le plutôt que de le supprimer." }
        }
        await ref.delete()
        if (snap.exists) {
            const p = toProperty(snap)
            await deleteImages([p.thumbnail ?? "", ...p.images].filter(Boolean))
        }
        return { success: true }
    } catch (err) {
        return fail("adminDeleteProperty", err)
    }
}

// ─── Application de gestion : résidences et synchronisation ─
export async function adminListResidences(): Promise<{ residences: Residence[]; status: GestionSyncStatus }> {
    await requireAdmin()
    const [snap, status] = await Promise.all([
        adminDb().collection("residences").get(),
        readGestionStatus(),
    ])
    const residences = snap.docs.map(toResidence)
        .sort((a, b) => Number(b.in_feed) - Number(a.in_feed) || a.nom.localeCompare(b.nom, "fr"))
    return { residences, status }
}

const residenceSchema = z.object({
    description: z.string().trim().max(10000).optional().nullable().transform((v) => (v ? v : null)),
    images: z.array(z.string().trim().max(2048)).max(30).default([]),
    thumbnail: z.string().trim().max(2048).optional().nullable().or(z.literal("")).transform((v) => (v ? v : null)),
})

export async function adminSaveResidence(residenceId: string, input: unknown): Promise<Result> {
    await requireAdmin()
    const parsed = residenceSchema.safeParse(input)
    if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? "Formulaire invalide" }
    const cloudName = process.env.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME
    const { images, description } = parsed.data
    if (images.some((u) => !ourPublicId(u, cloudName))) {
        return { success: false, error: "Une des photos n'a pas été envoyée via le panel." }
    }
    const thumbnail = parsed.data.thumbnail && images.includes(parsed.data.thumbnail) ? parsed.data.thumbnail : images[0] ?? null
    try {
        const ref = adminDb().collection("residences").doc(id(residenceId))
        const before = await ref.get()
        if (!before.exists) return { success: false, error: "Résidence introuvable." }
        await ref.update({ description, images, thumbnail, updated_at: FieldValue.serverTimestamp() })
        const old = toResidence(before)
        await deleteImages([...old.images, old.thumbnail ?? ""].filter((u) => u && !images.includes(u)))
        return { success: true }
    } catch (err) {
        return fail("adminSaveResidence", err)
    }
}

export async function adminSyncGestion(): Promise<
    { success: true; summary: SyncSummary } | { success: false; error: string }
> {
    await requireAdmin()
    if (!(await rateLimit("gestion-sync", 6, 600))) {
        return { success: false, error: "Trop de synchronisations rapprochées. Réessayez dans quelques minutes." }
    }
    const result = await syncGestion()
    return result.ok ? { success: true, summary: result.summary } : { success: false, error: result.error }
}

// ─── Messages ────────────────────────────────────────────────
const messageStatus = z.enum(["nouveau", "lu", "traité", "archivé"])

export async function adminListMessages(): Promise<ContactMessage[]> {
    return listCollection<ContactMessage>("contact_messages")
}

export async function adminUpdateMessageStatus(messageId: string, status: MessageStatus): Promise<Result> {
    await requireAdmin()
    try {
        await adminDb().collection("contact_messages").doc(id(messageId)).update({ status: messageStatus.parse(status) })
        return { success: true }
    } catch (err) {
        return fail("adminUpdateMessageStatus", err)
    }
}

export async function adminDeleteMessage(messageId: string): Promise<Result> {
    await requireAdmin()
    try {
        await adminDb().collection("contact_messages").doc(id(messageId)).delete()
        return { success: true }
    } catch (err) {
        return fail("adminDeleteMessage", err)
    }
}

// ─── Visites ─────────────────────────────────────────────────
const visitStatus = z.enum(["en_attente", "confirmée", "annulée"])

export async function adminListVisits(): Promise<VisitRequest[]> {
    return listCollection<VisitRequest>("visit_requests")
}

export async function adminUpdateVisitStatus(visitId: string, status: VisitStatus): Promise<Result> {
    await requireAdmin()
    try {
        await adminDb().collection("visit_requests").doc(id(visitId)).update({ status: visitStatus.parse(status) })
        return { success: true }
    } catch (err) {
        return fail("adminUpdateVisitStatus", err)
    }
}

export async function adminDeleteVisit(visitId: string): Promise<Result> {
    await requireAdmin()
    try {
        await adminDb().collection("visit_requests").doc(id(visitId)).delete()
        return { success: true }
    } catch (err) {
        return fail("adminDeleteVisit", err)
    }
}

// ─── Dossiers ────────────────────────────────────────────────
const dossierUpdate = z
    .object({
        status: z.enum(["en_attente", "en_cours", "validé", "refusé"]).optional(),
        note_admin: z.string().trim().max(5000).nullable().optional(),
    })
    .strict()

export async function adminListDossiers(): Promise<Dossier[]> {
    return listCollection<Dossier>("dossiers")
}

export async function adminUpdateDossier(
    dossierId: string,
    update: { status?: DossierStatus; note_admin?: string | null }
): Promise<Result> {
    await requireAdmin()
    const parsed = dossierUpdate.safeParse(update)
    if (!parsed.success) return { success: false, error: "Valeur invalide" }
    const data: Record<string, unknown> = { ...parsed.data }
    if (data.note_admin === "") data.note_admin = null
    if (parsed.data.status) {
        data.validated_at = parsed.data.status === "validé" ? FieldValue.serverTimestamp() : null
    }
    try {
        await adminDb().collection("dossiers").doc(id(dossierId)).update(data)
        return { success: true }
    } catch (err) {
        return fail("adminUpdateDossier", err)
    }
}

export async function adminDeleteDossier(dossierId: string): Promise<Result> {
    await requireAdmin()
    try {
        await adminDb().collection("dossiers").doc(id(dossierId)).delete()
        return { success: true }
    } catch (err) {
        return fail("adminDeleteDossier", err)
    }
}
