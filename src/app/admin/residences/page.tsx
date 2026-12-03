"use client"

import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import {
    Building, CheckCircle2, AlertTriangle, Loader2, RefreshCw, Save, X, Edit2, ImageOff, MapPin,
} from "lucide-react"
import type { GestionSyncStatus, Property, Residence } from "@/types/database"
import { cn } from "@/lib/utils"
import {
    adminListProperties, adminListResidences, adminSaveResidence, adminSyncGestion,
} from "@/app/actions/admin"
import { ImageUpload } from "@/components/admin/image-upload"

const fmtDate = (iso: string | null) =>
    iso ? new Date(iso).toLocaleString("fr-FR", { dateStyle: "medium", timeStyle: "short" }) : "jamais"

export default function AdminResidences() {
    const [residences, setResidences] = useState<Residence[]>([])
    const [apartments, setApartments] = useState<Property[]>([])
    const [status, setStatus] = useState<GestionSyncStatus | null>(null)
    const [loading, setLoading] = useState(true)
    const [syncing, setSyncing] = useState(false)
    const [syncMsg, setSyncMsg] = useState<{ ok: boolean; text: string } | null>(null)
    const [edit, setEdit] = useState<Residence | null>(null)
    const [form, setForm] = useState({ description: "", images: [] as string[], thumbnail: "" })
    const [saving, setSaving] = useState(false)

    const load = useCallback(async () => {
        setLoading(true)
        try {
            const [{ residences, status }, props] = await Promise.all([adminListResidences(), adminListProperties()])
            setResidences(residences)
            setStatus(status)
            setApartments(props.filter((p) => p.source === "gestion"))
        } catch {
            alert("Erreur de chargement.")
        }
        setLoading(false)
    }, [])

    // eslint-disable-next-line react-hooks/set-state-in-effect
    useEffect(() => { load() }, [load])

    async function runSync() {
        setSyncing(true)
        setSyncMsg(null)
        const r = await adminSyncGestion()
        setSyncMsg(r.success
            ? { ok: true, text: `Synchronisation réussie : ${r.summary.apartments} appartement(s) libre(s) dans ${r.summary.residences} résidence(s) · ${r.summary.added} ajouté(s) · ${r.summary.removed} retiré(s).` }
            : { ok: false, text: r.error })
        setSyncing(false)
        load()
    }

    function openEdit(r: Residence) {
        setForm({ description: r.description ?? "", images: r.images, thumbnail: r.thumbnail ?? "" })
        setEdit(r)
    }

    async function save() {
        if (!edit) return
        setSaving(true)
        const r = await adminSaveResidence(edit.id, form)
        setSaving(false)
        if (!r.success) return alert(`Erreur : ${r.error}`)
        setEdit(null)
        load()
    }

    const aptsOf = (residId: string) => apartments.filter((a) => a.gestion?.resid_id === residId)

    return (
        <div className="p-6 md:p-8 space-y-6">
            <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
                <div>
                    <div className="flex items-center gap-3 mb-2">
                        <div className="h-px w-8 bg-red" />
                        <span className="text-red text-xs tracking-[0.3em] uppercase">Application de gestion</span>
                    </div>
                    <h1 className="text-3xl font-serif font-light text-foreground">Résidences</h1>
                </div>
                <button
                    onClick={runSync}
                    disabled={syncing || !status?.configured}
                    className="inline-flex items-center gap-2 px-6 py-3 bg-red text-white text-xs uppercase tracking-widest hover:bg-red/90 disabled:opacity-60 transition-colors"
                >
                    <RefreshCw className={cn("w-4 h-4", syncing && "animate-spin")} />
                    Synchroniser maintenant
                </button>
            </div>

            {/* État de la synchronisation */}
            {status && (
                <div className={cn(
                    "border px-5 py-4 text-sm flex gap-3",
                    !status.configured ? "border-border bg-white"
                        : status.ok === false ? "border-rose-300 bg-rose-50" : "border-emerald-300/60 bg-emerald-50/60"
                )}>
                    {status.ok === false
                        ? <AlertTriangle className="w-5 h-5 text-rose-500 shrink-0" />
                        : <CheckCircle2 className={cn("w-5 h-5 shrink-0", status.configured ? "text-emerald-600" : "text-muted-foreground")} />}
                    <div className="space-y-1">
                        {!status.configured ? (
                            <p className="text-foreground">
                                La connexion à l&apos;application de gestion n&apos;est pas encore configurée
                                (adresse et clé de l&apos;API à renseigner dans Vercel).
                            </p>
                        ) : (
                            <>
                                <p className="text-foreground">
                                    Import automatique une fois par jour. Dernière tentative : <b>{fmtDate(status.at)}</b>
                                    {status.ok === false && <> · dernier import réussi : <b>{fmtDate(status.last_success_at)}</b></>}
                                </p>
                                {status.ok === false
                                    ? <p className="text-rose-600">{status.error}</p>
                                    : status.at && <p className="text-muted-foreground">
                                        {status.apartments} appartement(s) libre(s) dans {status.residences} résidence(s).
                                    </p>}
                            </>
                        )}
                        {syncMsg && <p className={syncMsg.ok ? "text-emerald-700" : "text-rose-600"}>{syncMsg.text}</p>}
                    </div>
                </div>
            )}

            <p className="text-sm text-muted-foreground">
                Les photos et la description d&apos;une résidence sont utilisées pour tous ses appartements
                qui n&apos;ont pas leurs propres photos. Pour un appartement précis, passez par{" "}
                <Link href="/admin/biens" className="text-red underline">Biens</Link>.
            </p>

            {loading ? (
                <div className="flex justify-center py-16"><Loader2 className="w-6 h-6 text-red animate-spin" /></div>
            ) : residences.length === 0 ? (
                <div className="text-center py-16 bg-white border border-border">
                    <Building className="w-10 h-10 text-muted-foreground mx-auto mb-3" />
                    <p className="text-muted-foreground text-sm">Aucune résidence reçue pour l&apos;instant.</p>
                </div>
            ) : (
                <div className="grid md:grid-cols-2 gap-4">
                    {residences.map((r) => {
                        const apts = aptsOf(r.id)
                        const free = apts.filter((a) => a.in_feed)
                        return (
                            <div key={r.id} className={cn("bg-white border border-border flex", !r.in_feed && "opacity-60")}>
                                <div className="w-28 shrink-0 bg-cover bg-center bg-muted flex items-center justify-center"
                                    style={r.thumbnail ? { backgroundImage: `url('${r.thumbnail}')` } : undefined}>
                                    {!r.thumbnail && <ImageOff className="w-6 h-6 text-muted-foreground" />}
                                </div>
                                <div className="flex-1 p-4 min-w-0">
                                    <div className="flex items-start justify-between gap-2">
                                        <div className="min-w-0">
                                            <p className="font-medium text-foreground truncate">{r.nom}</p>
                                            <p className="flex items-center gap-1 text-xs text-muted-foreground mt-0.5">
                                                <MapPin className="w-3 h-3 text-red shrink-0" />
                                                <span className="truncate">{[r.commune, r.adresse].filter(Boolean).join(" · ")}</span>
                                            </p>
                                        </div>
                                        <button onClick={() => openEdit(r)} title="Photos et description"
                                            className="w-8 h-8 shrink-0 flex items-center justify-center border border-border text-muted-foreground hover:border-red hover:text-red transition-colors">
                                            <Edit2 className="w-3.5 h-3.5" />
                                        </button>
                                    </div>
                                    <p className="text-xs mt-3">
                                        <span className={free.length ? "text-emerald-700" : "text-muted-foreground"}>
                                            {free.length} appartement(s) libre(s)
                                        </span>
                                        {!r.in_feed && <span className="text-muted-foreground"> · absente de la dernière liste</span>}
                                        {r.images.length === 0 && <span className="text-amber-600"> · aucune photo</span>}
                                    </p>
                                    {free.length > 0 && (
                                        <p className="text-xs text-muted-foreground mt-1 truncate">
                                            {free.map((a) => `${a.gestion?.appart_nom} (${a.gestion?.pieces}p)`).join(", ")}
                                        </p>
                                    )}
                                </div>
                            </div>
                        )
                    })}
                </div>
            )}

            {edit && (
                <div className="fixed inset-0 z-50 flex items-start justify-center p-4 md:p-8 overflow-y-auto">
                    <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={() => setEdit(null)} />
                    <div className="relative w-full max-w-2xl bg-white border border-border z-10 shadow-2xl my-auto">
                        <div className="flex items-center justify-between px-6 py-4 border-b border-border">
                            <h2 className="text-xl font-serif text-foreground">{edit.nom}</h2>
                            <button onClick={() => setEdit(null)}><X className="w-5 h-5 text-muted-foreground hover:text-foreground" /></button>
                        </div>
                        <div className="p-6 space-y-5 max-h-[70vh] overflow-y-auto">
                            <p className="text-xs text-muted-foreground">
                                {[edit.commune, edit.adresse].filter(Boolean).join(" · ")} — nom et adresse viennent de l&apos;application de gestion.
                            </p>
                            <div className="space-y-1.5">
                                <label className="text-xs uppercase tracking-wider text-muted-foreground">Photos de la résidence</label>
                                <ImageUpload
                                    images={form.images}
                                    thumbnail={form.thumbnail}
                                    onChange={({ images, thumbnail }) => setForm((f) => ({ ...f, images, thumbnail }))}
                                />
                            </div>
                            <div className="space-y-1.5">
                                <label className="text-xs uppercase tracking-wider text-muted-foreground">Description</label>
                                <textarea value={form.description} rows={5}
                                    onChange={(e) => setForm({ ...form, description: e.target.value })}
                                    placeholder="Cadre, équipements, sécurité, parking..."
                                    className="w-full bg-background border border-border px-3 py-2.5 text-sm text-foreground focus:border-red focus:outline-none resize-none" />
                            </div>
                        </div>
                        <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-border">
                            <button onClick={() => setEdit(null)}
                                className="px-6 py-2.5 border border-border text-sm text-muted-foreground hover:text-foreground">Annuler</button>
                            <button onClick={save} disabled={saving}
                                className="flex items-center gap-2 px-6 py-2.5 bg-red text-white text-sm hover:bg-red/90 disabled:opacity-60">
                                {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                                Enregistrer
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    )
}
