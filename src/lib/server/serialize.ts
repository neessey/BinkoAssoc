import "server-only"
import { Timestamp, type DocumentSnapshot } from "firebase-admin/firestore"
import type { GestionRef, Property, Residence } from "@/types/database"

/** Convertit un document Firestore en objet simple (Timestamps → ISO) transmissible au client. */
export function serializeDoc<T>(snap: DocumentSnapshot): T {
    const data = snap.data() ?? {}
    const out: Record<string, unknown> = { id: snap.id }
    for (const [k, v] of Object.entries(data)) {
        out[k] = v instanceof Timestamp ? v.toDate().toISOString() : v
    }
    return out as T
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0)

/** Garantit une forme stable pour un bien, même si un champ manque en base. */
export function toProperty(snap: DocumentSnapshot): Property {
    const d = serializeDoc<Record<string, unknown>>(snap)
    return {
        id: snap.id,
        created_at: (d.created_at as string) ?? "",
        updated_at: (d.updated_at as string) ?? "",
        title: (d.title as string) ?? "",
        description: (d.description as string | null) ?? null,
        location: (d.location as string) ?? "",
        quartier: (d.quartier as string | null) ?? null,
        type: (d.type as Property["type"]) ?? "location",
        price: num(d.price),
        price_label: (d.price_label as string | null) ?? null,
        beds: num(d.beds),
        baths: num(d.baths),
        room: num(d.room),
        kitchen: num(d.kitchen),
        toilet: num(d.toilet),
        parking: num(d.parking),
        balcon: num(d.balcon),
        area: d.area == null ? null : num(d.area),
        images: Array.isArray(d.images) ? (d.images as string[]) : [],
        thumbnail: (d.thumbnail as string | null) ?? null,
        featured: d.featured === true,
        available: d.available !== false,
        city: (d.city as string) ?? "Abidjan",
        country: (d.country as string) ?? "Côte d'Ivoire",
        source: d.source === "gestion" ? "gestion" : "manuel",
        gestion: toGestionRef(d.gestion),
        in_feed: d.in_feed === true,
        hidden: d.hidden === true,
    }
}

function toGestionRef(v: unknown): GestionRef | null {
    if (!v || typeof v !== "object") return null
    const g = v as Record<string, unknown>
    return {
        resid_id: String(g.resid_id ?? ""),
        resid_nom: String(g.resid_nom ?? ""),
        appart_id: String(g.appart_id ?? ""),
        appart_nom: String(g.appart_nom ?? ""),
        pieces: num(g.pieces),
    }
}

export function toResidence(snap: DocumentSnapshot): Residence {
    const d = serializeDoc<Record<string, unknown>>(snap)
    return {
        id: snap.id,
        nom: (d.nom as string) ?? "",
        commune: (d.commune as string) ?? "",
        adresse: (d.adresse as string) ?? "",
        in_feed: d.in_feed === true,
        appart_count: num(d.appart_count),
        description: (d.description as string | null) ?? null,
        images: Array.isArray(d.images) ? (d.images as string[]) : [],
        thumbnail: (d.thumbnail as string | null) ?? null,
    }
}

/** Tri : vedettes d'abord, puis plus récents. */
export function sortProperties(list: Property[]): Property[] {
    return list.sort(
        (a, b) => Number(b.featured) - Number(a.featured) || b.created_at.localeCompare(a.created_at)
    )
}
