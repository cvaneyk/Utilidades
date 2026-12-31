import { useState, useCallback, useRef, useEffect } from "react";
import axios from "axios";
import { toast } from "sonner";
import {
    Scissors,
    Upload,
    Download,
    X,
    Check,
    AlertCircle,
    Loader2,
    Sparkles,
    Zap,
    MousePointerClick,
    Plus,
    Minus,
    Undo2,
    Trash2,
    Eye,
    Info,
    SplitSquareHorizontal,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import {
    Dialog,
    DialogContent,
    DialogHeader,
    DialogTitle,
    DialogDescription,
} from "@/components/ui/dialog";
import JSZip from "jszip";
import { saveAs } from "file-saver";
import config from "@/config";

const API = config.API_URL;

const CUTOUT_MODES = [
    {
        value: "auto",
        label: "Automático rápido",
        model: "IS-Net",
        badge: "Rápido",
        icon: Zap,
        desc: "Recorta el sujeto principal automáticamente. Ideal para productos y lotes de hasta 10 imágenes.",
    },
    {
        value: "hq",
        label: "Alta precisión",
        model: "BiRefNet-lite",
        badge: "Máx. detalle",
        icon: Sparkles,
        desc: "Máxima definición en pelo, transparencias y bordes complejos. Soporta lotes de hasta 10 imágenes.",
    },
    {
        value: "interactive",
        label: "Interactivo por clic",
        model: "SAM",
        badge: "Manual + IA",
        icon: MousePointerClick,
        desc: "Haz clic sobre el objeto exacto que quieres recortar (añade puntos para incluir o excluir zonas).",
    },
];

const COLOR_SWATCHES = [
    { hex: "#FFFFFF", label: "Blanco puro" },
    { hex: "#F5F5F5", label: "Estudio claro" },
    { hex: "#E5E7EB", label: "Gris suave" },
    { hex: "#111111", label: "Negro" },
];

const MIME_MAP = {
    WEBP: "image/webp",
    JPEG: "image/jpeg",
    PNG: "image/png",
};

const CHECKERBOARD_STYLE = {
    backgroundImage:
        "linear-gradient(45deg, rgba(255,255,255,0.08) 25%, transparent 25%), " +
        "linear-gradient(-45deg, rgba(255,255,255,0.08) 25%, transparent 25%), " +
        "linear-gradient(45deg, transparent 75%, rgba(255,255,255,0.08) 75%), " +
        "linear-gradient(-45deg, transparent 75%, rgba(255,255,255,0.08) 75%)",
    backgroundSize: "14px 14px",
    backgroundPosition: "0 0, 0 7px, 7px -7px, -7px 0",
};

export default function SubjectCutout() {
    const [cutoutMode, setCutoutMode] = useState("auto"); // "auto" | "hq" | "interactive"

    // Batch files for auto / hq
    const [files, setFiles] = useState([]);
    const [filePreviewUrls, setFilePreviewUrls] = useState([]);

    // Interactive mode single image + points
    const [interactiveFile, setInteractiveFile] = useState(null);
    const [interactiveUrl, setInteractiveUrl] = useState("");
    const [naturalSize, setNaturalSize] = useState({ width: 0, height: 0 });
    const [points, setPoints] = useState([]); // [{ x, y, label: 1 | 0 }]
    const [pointTool, setPointTool] = useState(1); // 1 = include, 0 = exclude

    // Results & UI state
    const [results, setResults] = useState([]);
    const [loading, setLoading] = useState(false);
    const [dragging, setDragging] = useState(false);
    const [statusMessage, setStatusMessage] = useState("");
    const [compareItem, setCompareItem] = useState(null);
    const [compareSplit, setCompareSplit] = useState(50);

    // Export & finish options
    const [bgMode, setBgMode] = useState("transparent"); // "transparent" | "solid"
    const [bgColor, setBgColor] = useState("#FFFFFF");
    const [autoCrop, setAutoCrop] = useState(false);
    const [paddingPercent, setPaddingPercent] = useState(5);
    const [addShadow, setAddShadow] = useState(false);
    const [addOutline, setAddOutline] = useState(false);
    const [outlineColor, setOutlineColor] = useState("#FFFFFF");
    const [outlineWidth, setOutlineWidth] = useState(8);
    const [outputFormat, setOutputFormat] = useState("PNG");
    const [quality, setQuality] = useState("90");

    const batchInputRef = useRef(null);
    const interactiveInputRef = useRef(null);
    const interactiveImgRef = useRef(null);

    // Revoke object URLs on unmount
    useEffect(() => {
        return () => {
            filePreviewUrls.forEach((url) => URL.revokeObjectURL(url));
        };
    }, [filePreviewUrls]);

    useEffect(() => {
        return () => {
            if (interactiveUrl) URL.revokeObjectURL(interactiveUrl);
        };
    }, [interactiveUrl]);

    const handleModeChange = (nextMode) => {
        setCutoutMode(nextMode);
        setResults([]);
        // If switching into interactive with a file already loaded in batch, reuse the first file seamlessly
        if (nextMode === "interactive" && !interactiveFile && files.length > 0) {
            loadInteractiveFile(files[0]);
        }
    };

    const loadInteractiveFile = (file) => {
        if (!file || !file.type.startsWith("image/")) {
            toast.error("Selecciona una imagen válida");
            return;
        }
        if (interactiveUrl) URL.revokeObjectURL(interactiveUrl);
        const url = URL.createObjectURL(file);
        setInteractiveFile(file);
        setInteractiveUrl(url);
        setPoints([]);
        setNaturalSize({ width: 0, height: 0 });
        setResults([]);
    };

    const handleBatchAdd = (incoming) => {
        const imgs = Array.from(incoming).filter((f) => f.type.startsWith("image/"));
        if (imgs.length === 0) return;
        if (imgs.length + files.length > 10) {
            toast.error("Máximo 10 imágenes por lote");
            return;
        }
        const newUrls = imgs.map((f) => URL.createObjectURL(f));
        setFiles((prev) => [...prev, ...imgs]);
        setFilePreviewUrls((prev) => [...prev, ...newUrls]);
    };

    const removeBatchFile = (index) => {
        URL.revokeObjectURL(filePreviewUrls[index]);
        setFiles((prev) => prev.filter((_, i) => i !== index));
        setFilePreviewUrls((prev) => prev.filter((_, i) => i !== index));
    };

    const handleDragOver = useCallback((e) => {
        e.preventDefault();
        setDragging(true);
    }, []);

    const handleDragLeave = useCallback((e) => {
        e.preventDefault();
        setDragging(false);
    }, []);

    const handleDrop = useCallback(
        (e) => {
            e.preventDefault();
            setDragging(false);
            if (cutoutMode === "interactive") {
                const dropped = Array.from(e.dataTransfer.files).find((f) => f.type.startsWith("image/"));
                if (dropped) loadInteractiveFile(dropped);
            } else {
                handleBatchAdd(e.dataTransfer.files);
            }
        },
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [cutoutMode, files.length, interactiveUrl]
    );

    const addInteractivePoint = (e, forcedLabel = null) => {
        const imgEl = interactiveImgRef.current;
        if (!imgEl || !naturalSize.width || !naturalSize.height) return;

        const rect = imgEl.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;

        const relX = (e.clientX - rect.left) / rect.width;
        const relY = (e.clientY - rect.top) / rect.height;
        if (relX < 0 || relX > 1 || relY < 0 || relY > 1) return;

        const x = Math.round(relX * naturalSize.width);
        const y = Math.round(relY * naturalSize.height);
        const label = forcedLabel !== null ? forcedLabel : pointTool;

        setPoints((prev) => [...prev, { x, y, label }]);
    };

    const handleSubmit = async (e) => {
        e.preventDefault();

        const targetFiles = cutoutMode === "interactive" ? (interactiveFile ? [interactiveFile] : []) : files;
        if (targetFiles.length === 0) {
            toast.error("Selecciona al menos una imagen");
            return;
        }
        if (cutoutMode === "interactive" && points.length === 0) {
            toast.error("Haz al menos un clic sobre el objeto que quieres recortar");
            return;
        }

        setLoading(true);
        const modeLabel =
            cutoutMode === "hq"
                ? "Recortando con BiRefNet-lite (alta precisión)..."
                : cutoutMode === "interactive"
                ? "Recortando tu selección con SAM..."
                : "Recortando sujeto con IS-Net...";
        setStatusMessage(modeLabel);

        try {
            const formData = new FormData();
            targetFiles.forEach((f) => formData.append("files", f));
            formData.append("mode", cutoutMode);
            if (cutoutMode === "interactive") {
                formData.append("points", JSON.stringify(points));
            }
            formData.append("auto_crop", String(autoCrop));
            formData.append("padding_percent", String(autoCrop ? paddingPercent : 0));
            formData.append("bg_mode", bgMode);
            formData.append("bg_color", bgColor);
            formData.append("add_shadow", String(addShadow));
            formData.append("add_outline", String(addOutline));
            formData.append("outline_color", outlineColor);
            formData.append("outline_width", String(outlineWidth));
            formData.append("output_format", outputFormat);
            formData.append("quality", quality);

            const response = await axios.post(`${API}/images/cutout`, formData, {
                headers: { "Content-Type": "multipart/form-data" },
                timeout: 240000,
            });

            const apiResults = response.data.images.map((item, idx) => ({
                ...item,
                originalPreviewUrl:
                    cutoutMode === "interactive" ? interactiveUrl : filePreviewUrls[idx] || "",
                sameDimensions: item.original_size === item.new_size,
            }));
            setResults(apiResults);

            const ok = apiResults.filter((r) => r.success).length;
            const fail = apiResults.filter((r) => !r.success).length;
            if (fail > 0) {
                const msg = `${ok} recortada(s), ${fail} error(es)`;
                setStatusMessage(msg);
                toast.warning(msg);
            } else {
                const msg = `${ok} recorte(s) completado(s)`;
                setStatusMessage(msg);
                toast.success(`${ok} sujeto(s) recortado(s)!`);
            }
        } catch (error) {
            const detail = error.response?.data?.detail || "Error al recortar sujeto";
            setStatusMessage(detail);
            toast.error(detail);
        } finally {
            setLoading(false);
        }
    };

    const getDataUrl = (img) => {
        const mime = MIME_MAP[img.format] || "image/png";
        return `data:${mime};base64,${img.img_base64}`;
    };

    const downloadSingle = (img) => {
        const binary = atob(img.img_base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        const blob = new Blob([bytes], { type: MIME_MAP[img.format] || "image/png" });
        saveAs(blob, img.new_name);
    };

    const downloadAll = async () => {
        const successful = results.filter((img) => img.success);
        if (successful.length === 0) return;
        if (successful.length === 1) {
            downloadSingle(successful[0]);
            return;
        }
        const zip = new JSZip();
        successful.forEach((img) => {
            const binary = atob(img.img_base64);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            zip.file(img.new_name, new Blob([bytes], { type: MIME_MAP[img.format] || "image/png" }));
        });
        const blob = await zip.generateAsync({ type: "blob" });
        saveAs(blob, "sujetos-recortados.zip");
    };

    const formatSize = (bytes) => {
        if (bytes < 1024) return `${bytes} B`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
        return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
    };

    const showBgColorPicker = bgMode === "solid" || outputFormat === "JPEG";
    const jpegWarning = outputFormat === "JPEG" && bgMode === "transparent";
    const interactiveResult = cutoutMode === "interactive" && results.length > 0 && results[0].success ? results[0] : null;

    return (
        <div className="animate-in space-y-6">
            {/* Header */}
            <div className="flex items-center gap-3 mb-8 mt-8">
                <div className="w-12 h-12 rounded-xl bg-gradient-to-br from-emerald-500 to-cyan-400 flex items-center justify-center">
                    <Scissors className="w-6 h-6 text-white" />
                </div>
                <div>
                    <h1 className="text-3xl font-bold tracking-tight">Recortar Sujeto</h1>
                    <p className="text-muted-foreground">
                        Aísla personas, productos u objetos con 3 modos de IA gratuitos en tu servidor
                    </p>
                </div>
            </div>

            <form
                onSubmit={handleSubmit}
                className="max-w-5xl mx-auto space-y-6"
                aria-label="Configuración de recorte de sujeto"
            >
                {/* Step 1: Choose Cutout Mode */}
                <Card className="bg-card/40 backdrop-blur-md border-white/5">
                    <CardHeader>
                        <CardTitle className="text-lg">1. Elige la opción de recorte</CardTitle>
                    </CardHeader>
                    <CardContent>
                        <fieldset>
                            <legend className="sr-only">Opción de recorte con IA</legend>
                            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                                {CUTOUT_MODES.map((opt) => {
                                    const Icon = opt.icon;
                                    const checked = cutoutMode === opt.value;
                                    return (
                                        <label
                                            key={opt.value}
                                            htmlFor={`cutout-mode-${opt.value}`}
                                            className={`relative flex flex-col gap-2 p-4 rounded-xl border cursor-pointer transition-all focus-within:ring-2 focus-within:ring-ring ${
                                                checked
                                                    ? "bg-primary/10 border-primary/60 shadow-[0_0_24px_-10px_hsl(var(--primary)/0.5)]"
                                                    : "bg-black/20 border-white/10 hover:border-white/25"
                                            }`}
                                        >
                                            <div className="flex items-center justify-between gap-2">
                                                <div className="flex items-center gap-2.5">
                                                    <input
                                                        id={`cutout-mode-${opt.value}`}
                                                        type="radio"
                                                        name="cutout_mode"
                                                        value={opt.value}
                                                        checked={checked}
                                                        onChange={() => handleModeChange(opt.value)}
                                                        className="accent-primary"
                                                    />
                                                    <Icon className={`w-4 h-4 ${checked ? "text-primary" : "text-muted-foreground"}`} />
                                                    <span className="font-semibold text-sm">{opt.label}</span>
                                                </div>
                                                <span className="text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded bg-white/10 text-muted-foreground font-semibold">
                                                    {opt.badge}
                                                </span>
                                            </div>
                                            <p className="text-xs text-muted-foreground leading-relaxed">{opt.desc}</p>
                                            <span className="text-[11px] font-mono text-primary/80 mt-auto pt-1">
                                                Modelo: {opt.model} · 100% gratis
                                            </span>
                                        </label>
                                    );
                                })}
                            </div>
                        </fieldset>
                    </CardContent>
                </Card>

                {/* Step 2: Image Upload or Interactive Canvas */}
                <Card className="bg-card/40 backdrop-blur-md border-white/5">
                    <CardHeader>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <CardTitle className="text-lg">
                                {cutoutMode === "interactive"
                                    ? "2. Sube una imagen y haz clic sobre el objeto"
                                    : "2. Sube tus imágenes"}
                            </CardTitle>
                            {cutoutMode === "interactive" && interactiveFile && (
                                <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    onClick={() => interactiveInputRef.current?.click()}
                                    className="bg-black/20 border-white/10"
                                >
                                    <Upload className="w-3.5 h-3.5 mr-1.5" />
                                    Cambiar imagen
                                </Button>
                            )}
                        </div>
                    </CardHeader>
                    <CardContent className="space-y-4">
                        {cutoutMode === "interactive" ? (
                            <>
                                <input
                                    ref={interactiveInputRef}
                                    id="interactive-file-input"
                                    type="file"
                                    accept="image/*"
                                    className="sr-only"
                                    onChange={(e) => {
                                        if (e.target.files?.[0]) loadInteractiveFile(e.target.files[0]);
                                        e.target.value = "";
                                    }}
                                />

                                {!interactiveFile ? (
                                    <div
                                        role="button"
                                        tabIndex={0}
                                        className={`drop-zone text-center cursor-pointer transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                                            dragging ? "dragging" : ""
                                        }`}
                                        onDragOver={handleDragOver}
                                        onDragLeave={handleDragLeave}
                                        onDrop={handleDrop}
                                        onClick={() => interactiveInputRef.current?.click()}
                                        onKeyDown={(e) => {
                                            if (e.key === "Enter" || e.key === " ") {
                                                e.preventDefault();
                                                interactiveInputRef.current?.click();
                                            }
                                        }}
                                    >
                                        <MousePointerClick className="w-10 h-10 mx-auto mb-3 text-muted-foreground" />
                                        <p className="font-medium">Arrastra una imagen aquí o haz clic para seleccionar</p>
                                        <p className="text-sm text-muted-foreground mt-1">
                                            Luego podrás hacer clic directamente sobre el sujeto que quieras recortar
                                        </p>
                                    </div>
                                ) : (
                                    <div className="space-y-4">
                                        {/* Interactive Toolbar */}
                                        <div className="flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl bg-black/25 border border-white/10">
                                            <div className="flex flex-wrap items-center gap-2">
                                                <Button
                                                    type="button"
                                                    size="sm"
                                                    variant={pointTool === 1 ? "default" : "outline"}
                                                    onClick={() => setPointTool(1)}
                                                    className={
                                                        pointTool === 1
                                                            ? "bg-emerald-600 hover:bg-emerald-500 text-white"
                                                            : "bg-black/20 border-white/10"
                                                    }
                                                >
                                                    <Plus className="w-4 h-4 mr-1" />
                                                    Incluir (clic izq.)
                                                </Button>
                                                <Button
                                                    type="button"
                                                    size="sm"
                                                    variant={pointTool === 0 ? "default" : "outline"}
                                                    onClick={() => setPointTool(0)}
                                                    className={
                                                        pointTool === 0
                                                            ? "bg-rose-600 hover:bg-rose-500 text-white"
                                                            : "bg-black/20 border-white/10"
                                                    }
                                                >
                                                    <Minus className="w-4 h-4 mr-1" />
                                                    Excluir (clic der.)
                                                </Button>
                                            </div>
                                            <div className="flex items-center gap-2">
                                                <span className="text-xs text-muted-foreground">
                                                    {points.length} punto(s)
                                                </span>
                                                <Button
                                                    type="button"
                                                    size="sm"
                                                    variant="ghost"
                                                    disabled={points.length === 0}
                                                    onClick={() => setPoints((prev) => prev.slice(0, -1))}
                                                >
                                                    <Undo2 className="w-4 h-4 mr-1" />
                                                    Deshacer
                                                </Button>
                                                <Button
                                                    type="button"
                                                    size="sm"
                                                    variant="ghost"
                                                    disabled={points.length === 0}
                                                    onClick={() => setPoints([])}
                                                >
                                                    <Trash2 className="w-4 h-4 mr-1" />
                                                    Limpiar
                                                </Button>
                                            </div>
                                        </div>

                                        {/* Canvas + Live Result side-by-side on desktop */}
                                        <div className={`grid gap-4 ${interactiveResult ? "grid-cols-1 lg:grid-cols-2" : "grid-cols-1"}`}>
                                            <div className="space-y-1.5">
                                                <p className="text-xs text-muted-foreground">
                                                    Haz clic sobre el sujeto (verde = incluir, clic derecho o rojo = excluir).
                                                </p>
                                                <div className="flex items-center justify-center rounded-xl bg-black/40 border border-white/10 p-2 overflow-hidden">
                                                    <div
                                                        className="relative inline-block select-none cursor-crosshair"
                                                        onClick={(e) => addInteractivePoint(e)}
                                                        onContextMenu={(e) => {
                                                            e.preventDefault();
                                                            addInteractivePoint(e, 0);
                                                        }}
                                                    >
                                                        <img
                                                            ref={interactiveImgRef}
                                                            src={interactiveUrl}
                                                            alt="Imagen para seleccionar sujeto"
                                                            draggable={false}
                                                            onLoad={(e) =>
                                                                setNaturalSize({
                                                                    width: e.currentTarget.naturalWidth,
                                                                    height: e.currentTarget.naturalHeight,
                                                                })
                                                            }
                                                            className="max-h-[460px] max-w-full block rounded-lg"
                                                        />
                                                        {naturalSize.width > 0 &&
                                                            points.map((pt, idx) => (
                                                                <span
                                                                    key={idx}
                                                                    className={`pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 w-6 h-6 rounded-full border-2 border-white shadow-lg flex items-center justify-center text-[11px] font-bold text-white ${
                                                                        pt.label === 1 ? "bg-emerald-500" : "bg-rose-500"
                                                                    }`}
                                                                    style={{
                                                                        left: `${(pt.x / naturalSize.width) * 100}%`,
                                                                        top: `${(pt.y / naturalSize.height) * 100}%`,
                                                                    }}
                                                                >
                                                                    {pt.label === 1 ? "+" : "−"}
                                                                </span>
                                                            ))}
                                                    </div>
                                                </div>
                                            </div>

                                            {interactiveResult && (
                                                <div className="space-y-1.5">
                                                    <div className="flex items-center justify-between">
                                                        <p className="text-xs text-primary font-medium">
                                                            Resultado actual ({interactiveResult.new_size} · {formatSize(interactiveResult.size_bytes)})
                                                        </p>
                                                        <Button
                                                            type="button"
                                                            size="sm"
                                                            variant="ghost"
                                                            className="h-6 text-xs"
                                                            onClick={() => downloadSingle(interactiveResult)}
                                                        >
                                                            <Download className="w-3.5 h-3.5 mr-1" />
                                                            Descargar
                                                        </Button>
                                                    </div>
                                                    <div
                                                        className="flex items-center justify-center rounded-xl border border-white/10 p-2 min-h-[240px]"
                                                        style={CHECKERBOARD_STYLE}
                                                    >
                                                        <img
                                                            src={getDataUrl(interactiveResult)}
                                                            alt="Resultado del recorte interactivo"
                                                            className="max-h-[460px] max-w-full object-contain rounded-lg"
                                                        />
                                                    </div>
                                                </div>
                                            )}
                                        </div>

                                        <p className="text-xs text-muted-foreground flex items-center gap-1.5">
                                            <Info className="w-3.5 h-3.5 shrink-0" />
                                            El primer recorte analiza la imagen (~2 s); si añades más puntos para refinar, los siguientes recortes tardan menos de 1 segundo.
                                        </p>
                                    </div>
                                )}
                            </>
                        ) : (
                            <>
                                <div
                                    role="button"
                                    tabIndex={0}
                                    className={`drop-zone text-center cursor-pointer transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                                        dragging ? "dragging" : ""
                                    }`}
                                    onDragOver={handleDragOver}
                                    onDragLeave={handleDragLeave}
                                    onDrop={handleDrop}
                                    onClick={() => batchInputRef.current?.click()}
                                    onKeyDown={(e) => {
                                        if (e.key === "Enter" || e.key === " ") {
                                            e.preventDefault();
                                            batchInputRef.current?.click();
                                        }
                                    }}
                                >
                                    <Upload className="w-10 h-10 mx-auto mb-3 text-muted-foreground" />
                                    <p className="font-medium">Arrastra imágenes aquí o haz clic para seleccionar</p>
                                    <p className="text-sm text-muted-foreground mt-1">
                                        JPG, PNG, WebP — hasta 10 imágenes en lote, 10MB cada una
                                    </p>
                                    <input
                                        ref={batchInputRef}
                                        id="cutout-batch-input"
                                        type="file"
                                        accept="image/*"
                                        multiple
                                        className="sr-only"
                                        onChange={(e) => {
                                            handleBatchAdd(e.target.files || []);
                                            e.target.value = "";
                                        }}
                                    />
                                </div>

                                {files.length > 0 && (
                                    <div className="space-y-2">
                                        {files.map((file, i) => (
                                            <div key={`${file.name}-${i}`} className="flex items-center justify-between p-2.5 bg-muted/30 rounded-lg gap-3">
                                                <div className="flex items-center gap-3 min-w-0 flex-1">
                                                    {filePreviewUrls[i] && (
                                                        <img
                                                            src={filePreviewUrls[i]}
                                                            alt=""
                                                            className="w-10 h-10 rounded object-cover border border-white/10 shrink-0"
                                                        />
                                                    )}
                                                    <span className="text-sm truncate">{file.name}</span>
                                                </div>
                                                <span className="text-xs text-muted-foreground shrink-0">{formatSize(file.size)}</span>
                                                <Button
                                                    type="button"
                                                    variant="ghost"
                                                    size="icon"
                                                    className="h-7 w-7 shrink-0"
                                                    onClick={() => removeBatchFile(i)}
                                                    aria-label={`Quitar ${file.name}`}
                                                >
                                                    <X className="w-4 h-4" />
                                                </Button>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </>
                        )}
                    </CardContent>
                </Card>

                {/* Step 3: Finishing & Export Options */}
                <Card className="bg-card/40 backdrop-blur-md border-white/5">
                    <CardHeader>
                        <CardTitle className="text-lg">3. Acabado y exportación</CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-5">
                        {/* Background & Effects */}
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <fieldset className="space-y-2">
                                <legend className="text-sm font-medium">Fondo del recorte</legend>
                                <div className="grid grid-cols-2 gap-2">
                                    <label
                                        htmlFor="cutout-bg-transparent"
                                        className={`flex items-center gap-2 p-3 rounded-lg border cursor-pointer text-sm ${
                                            bgMode === "transparent"
                                                ? "bg-primary/10 border-primary/50"
                                                : "bg-black/20 border-white/10"
                                        }`}
                                    >
                                        <input
                                            id="cutout-bg-transparent"
                                            type="radio"
                                            name="cutout_bg_mode"
                                            checked={bgMode === "transparent"}
                                            onChange={() => setBgMode("transparent")}
                                            className="accent-primary"
                                        />
                                        Transparente
                                    </label>
                                    <label
                                        htmlFor="cutout-bg-solid"
                                        className={`flex items-center gap-2 p-3 rounded-lg border cursor-pointer text-sm ${
                                            bgMode === "solid"
                                                ? "bg-primary/10 border-primary/50"
                                                : "bg-black/20 border-white/10"
                                        }`}
                                    >
                                        <input
                                            id="cutout-bg-solid"
                                            type="radio"
                                            name="cutout_bg_mode"
                                            checked={bgMode === "solid"}
                                            onChange={() => setBgMode("solid")}
                                            className="accent-primary"
                                        />
                                        Color sólido
                                    </label>
                                </div>
                            </fieldset>

                            <div className="space-y-2">
                                <Label htmlFor="cutout-format-trigger">Formato de salida</Label>
                                <Select value={outputFormat} onValueChange={setOutputFormat}>
                                    <SelectTrigger id="cutout-format-trigger" className="bg-black/20 border-white/10 h-[46px]">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="PNG">PNG (sin pérdida · transparencia)</SelectItem>
                                        <SelectItem value="WEBP">WebP (ligero · transparencia)</SelectItem>
                                        <SelectItem value="JPEG">JPEG (sin transparencia)</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                        </div>

                        {showBgColorPicker && (
                            <div className="p-3.5 rounded-xl bg-black/20 border border-white/10 space-y-2.5">
                                <Label htmlFor="cutout-bg-hex">
                                    {outputFormat === "JPEG" && bgMode === "transparent"
                                        ? "Color de fondo (JPEG no soporta transparencia)"
                                        : "Color de fondo"}
                                </Label>
                                <div className="flex flex-wrap items-center gap-3">
                                    <input
                                        type="color"
                                        value={/^#[0-9a-fA-F]{6}$/.test(bgColor) ? bgColor : "#FFFFFF"}
                                        onChange={(e) => setBgColor(e.target.value.toUpperCase())}
                                        aria-label="Selector visual de color de fondo"
                                        className="h-9 w-12 rounded cursor-pointer bg-transparent border border-white/15 p-0.5"
                                    />
                                    <Input
                                        id="cutout-bg-hex"
                                        type="text"
                                        value={bgColor}
                                        onChange={(e) => setBgColor(e.target.value)}
                                        maxLength={7}
                                        spellCheck={false}
                                        className="w-28 bg-black/30 border-white/10 font-mono text-sm"
                                    />
                                    <div className="flex items-center gap-1.5">
                                        {COLOR_SWATCHES.map((swatch) => (
                                            <button
                                                key={swatch.hex}
                                                type="button"
                                                onClick={() => setBgColor(swatch.hex)}
                                                title={swatch.label}
                                                aria-label={`Usar ${swatch.label}`}
                                                className={`w-7 h-7 rounded-md border ${
                                                    bgColor.toUpperCase() === swatch.hex
                                                        ? "border-primary ring-2 ring-primary/50"
                                                        : "border-white/20"
                                                }`}
                                                style={{ backgroundColor: swatch.hex }}
                                            />
                                        ))}
                                    </div>
                                </div>
                            </div>
                        )}

                        {jpegWarning && (
                            <div className="flex items-start gap-2.5 p-3 rounded-lg bg-amber-500/10 border border-amber-500/25 text-xs text-amber-200">
                                <Info className="w-4 h-4 shrink-0 mt-0.5" />
                                <span>
                                    JPEG no soporta fondo transparente; se rellenará con <code className="font-mono">{bgColor}</code>. Usa <strong>PNG</strong> o <strong>WebP</strong> para mantener transparencia.
                                </span>
                            </div>
                        )}

                        {/* Toggles: Auto-crop, Shadow, Sticker Outline */}
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-2 border-t border-white/5">
                            <div className="flex items-center justify-between gap-3 p-3 rounded-xl bg-black/20 border border-white/10">
                                <div>
                                    <Label htmlFor="autocrop-switch" className="text-sm font-medium cursor-pointer">
                                        Ajustar al sujeto
                                    </Label>
                                    <p className="text-xs text-muted-foreground">Recorta márgenes vacíos</p>
                                </div>
                                <Switch id="autocrop-switch" checked={autoCrop} onCheckedChange={setAutoCrop} />
                            </div>

                            <div className="flex items-center justify-between gap-3 p-3 rounded-xl bg-black/20 border border-white/10">
                                <div>
                                    <Label htmlFor="shadow-switch" className="text-sm font-medium cursor-pointer">
                                        Sombra suave
                                    </Label>
                                    <p className="text-xs text-muted-foreground">Sombra realista de estudio</p>
                                </div>
                                <Switch id="shadow-switch" checked={addShadow} onCheckedChange={setAddShadow} />
                            </div>

                            <div className="flex items-center justify-between gap-3 p-3 rounded-xl bg-black/20 border border-white/10">
                                <div>
                                    <Label htmlFor="outline-switch" className="text-sm font-medium cursor-pointer">
                                        Borde sticker
                                    </Label>
                                    <p className="text-xs text-muted-foreground">Contorno alrededor</p>
                                </div>
                                <Switch id="outline-switch" checked={addOutline} onCheckedChange={setAddOutline} />
                            </div>
                        </div>

                        {autoCrop && (
                            <div className="space-y-1.5">
                                <div className="flex items-center justify-between">
                                    <Label htmlFor="cutout-padding-input">Margen alrededor del sujeto ({paddingPercent}%)</Label>
                                    <span className="text-xs text-muted-foreground">Espacio libre al recortar márgenes</span>
                                </div>
                                <Input
                                    id="cutout-padding-input"
                                    type="range"
                                    min="0"
                                    max="30"
                                    value={paddingPercent}
                                    onChange={(e) => setPaddingPercent(Number(e.target.value))}
                                    className="accent-primary h-2"
                                />
                            </div>
                        )}

                        {addOutline && (
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 p-3.5 rounded-xl bg-black/20 border border-white/10">
                                <div className="space-y-1.5">
                                    <Label htmlFor="outline-color-hex">Color del borde sticker</Label>
                                    <div className="flex items-center gap-2.5">
                                        <input
                                            type="color"
                                            value={/^#[0-9a-fA-F]{6}$/.test(outlineColor) ? outlineColor : "#FFFFFF"}
                                            onChange={(e) => setOutlineColor(e.target.value.toUpperCase())}
                                            aria-label="Selector visual de color del borde"
                                            className="h-9 w-12 rounded cursor-pointer bg-transparent border border-white/15 p-0.5"
                                        />
                                        <Input
                                            id="outline-color-hex"
                                            type="text"
                                            value={outlineColor}
                                            onChange={(e) => setOutlineColor(e.target.value)}
                                            maxLength={7}
                                            spellCheck={false}
                                            className="w-28 bg-black/30 border-white/10 font-mono text-sm"
                                        />
                                    </div>
                                </div>
                                <div className="space-y-1.5">
                                    <Label htmlFor="outline-width-input">Grosor del borde ({outlineWidth} px)</Label>
                                    <Input
                                        id="outline-width-input"
                                        type="range"
                                        min="2"
                                        max="24"
                                        value={outlineWidth}
                                        onChange={(e) => setOutlineWidth(Number(e.target.value))}
                                        className="accent-primary h-2 mt-3"
                                    />
                                </div>
                            </div>
                        )}

                        {outputFormat !== "PNG" && (
                            <div className="space-y-1.5">
                                <Label htmlFor="cutout-quality-input">Calidad ({quality}%)</Label>
                                <Input
                                    id="cutout-quality-input"
                                    type="range"
                                    min="1"
                                    max="100"
                                    value={quality}
                                    onChange={(e) => setQuality(e.target.value)}
                                    className="accent-primary h-2"
                                />
                            </div>
                        )}

                        <Button
                            type="submit"
                            disabled={
                                loading ||
                                (cutoutMode === "interactive" ? !interactiveFile || points.length === 0 : files.length === 0)
                            }
                            className="w-full h-12 font-semibold text-base glow-accent"
                        >
                            {loading ? (
                                <>
                                    <Loader2 className="w-5 h-5 mr-2 animate-spin" />
                                    {statusMessage || "Recortando..."}
                                </>
                            ) : (
                                <>
                                    <Scissors className="w-5 h-5 mr-2" />
                                    {cutoutMode === "interactive"
                                        ? `Recortar selección (${points.length} punto${points.length === 1 ? "" : "s"})`
                                        : `Recortar ${files.length || ""} imagen${files.length === 1 ? "" : "es"}`}
                                </>
                            )}
                        </Button>
                    </CardContent>
                </Card>

                <div role="status" aria-live="polite" className="sr-only">
                    {statusMessage}
                </div>

                {/* Results */}
                {results.length > 0 && (
                    <Card className="bg-card/40 backdrop-blur-md border-white/5">
                        <CardHeader>
                            <div className="flex items-center justify-between">
                                <CardTitle className="text-lg">Resultados</CardTitle>
                                {results.some((r) => r.success) && (
                                    <Button type="button" size="sm" onClick={downloadAll}>
                                        <Download className="w-4 h-4 mr-2" />
                                        Descargar {results.filter((r) => r.success).length > 1 ? "todo (ZIP)" : ""}
                                    </Button>
                                )}
                            </div>
                        </CardHeader>
                        <CardContent className="space-y-3">
                            {results.map((img, i) => (
                                <div
                                    key={`${img.original_name}-${i}`}
                                    className={`p-3.5 rounded-xl border ${
                                        img.success
                                            ? "bg-muted/30 border-white/5"
                                            : "bg-destructive/10 border-destructive/30"
                                    }`}
                                >
                                    <div className="flex items-center justify-between gap-3">
                                        <div className="flex items-center gap-3 flex-1 min-w-0">
                                            {img.success ? (
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        setCompareSplit(50);
                                                        setCompareItem(img);
                                                    }}
                                                    className="relative w-16 h-16 rounded-lg overflow-hidden border border-white/10 shrink-0 group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                                    style={CHECKERBOARD_STYLE}
                                                    title="Comparar antes / después"
                                                    aria-label={`Comparar antes y después de ${img.new_name}`}
                                                >
                                                    <img
                                                        src={getDataUrl(img)}
                                                        alt={img.new_name}
                                                        className="w-full h-full object-contain"
                                                    />
                                                    <span className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                                                        <Eye className="w-4 h-4 text-white" />
                                                    </span>
                                                </button>
                                            ) : (
                                                <AlertCircle className="w-5 h-5 text-destructive shrink-0" />
                                            )}

                                            <div className="min-w-0">
                                                <div className="flex items-center gap-1.5">
                                                    {img.success && <Check className="w-4 h-4 text-primary shrink-0" />}
                                                    <p className="text-sm font-medium truncate">
                                                        {img.success ? img.new_name : img.original_name}
                                                    </p>
                                                </div>
                                                {img.success ? (
                                                    <p className="text-xs text-muted-foreground mt-0.5">
                                                        {img.original_size} →{" "}
                                                        <span className="text-primary font-medium">{img.new_size}</span>
                                                        {" · "}
                                                        {formatSize(img.size_bytes)} · {img.format}
                                                    </p>
                                                ) : (
                                                    <p className="text-xs text-destructive mt-0.5">{img.error}</p>
                                                )}
                                            </div>
                                        </div>

                                        {img.success && (
                                            <div className="flex items-center gap-1 shrink-0">
                                                <Button
                                                    type="button"
                                                    variant="ghost"
                                                    size="sm"
                                                    onClick={() => {
                                                        setCompareSplit(50);
                                                        setCompareItem(img);
                                                    }}
                                                    className="text-xs"
                                                >
                                                    <SplitSquareHorizontal className="w-4 h-4 mr-1" />
                                                    Comparar
                                                </Button>
                                                <Button
                                                    type="button"
                                                    variant="ghost"
                                                    size="icon"
                                                    onClick={() => downloadSingle(img)}
                                                    title="Descargar"
                                                    aria-label={`Descargar ${img.new_name}`}
                                                >
                                                    <Download className="w-4 h-4" />
                                                </Button>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            ))}
                        </CardContent>
                    </Card>
                )}
            </form>

            {/* Before / After Comparison Dialog */}
            <Dialog open={!!compareItem} onOpenChange={(open) => !open && setCompareItem(null)}>
                <DialogContent className="max-w-3xl bg-card border-white/10">
                    {compareItem && (
                        <>
                            <DialogHeader>
                                <DialogTitle className="truncate pr-6">{compareItem.new_name}</DialogTitle>
                                <DialogDescription>
                                    {compareItem.original_size} → {compareItem.new_size} ·{" "}
                                    {formatSize(compareItem.size_bytes)} · {compareItem.format}
                                </DialogDescription>
                            </DialogHeader>

                            {compareItem.originalPreviewUrl && compareItem.sameDimensions ? (
                                <div className="space-y-3">
                                    <div
                                        className="relative rounded-xl overflow-hidden border border-white/10 flex items-center justify-center max-h-[60vh] select-none"
                                        style={CHECKERBOARD_STYLE}
                                    >
                                        <div className="relative inline-block">
                                            {/* Cutout (After) underneath */}
                                            <img
                                                src={getDataUrl(compareItem)}
                                                alt="Después del recorte"
                                                className="max-h-[58vh] max-w-full block"
                                            />
                                            {/* Original (Before) clipped by slider */}
                                            <img
                                                src={compareItem.originalPreviewUrl}
                                                alt="Antes del recorte"
                                                className="absolute inset-0 w-full h-full object-contain pointer-events-none"
                                                style={{ clipPath: `inset(0 ${100 - compareSplit}% 0 0)` }}
                                            />
                                            {/* Divider line */}
                                            <div
                                                className="pointer-events-none absolute top-0 bottom-0 w-0.5 bg-white shadow-[0_0_8px_rgba(0,0,0,0.9)]"
                                                style={{ left: `${compareSplit}%` }}
                                            />
                                        </div>
                                        <span className="absolute top-2 left-2 text-[11px] font-medium px-2 py-0.5 rounded bg-black/70 text-white">
                                            Antes
                                        </span>
                                        <span className="absolute top-2 right-2 text-[11px] font-medium px-2 py-0.5 rounded bg-black/70 text-emerald-300">
                                            Después
                                        </span>
                                    </div>
                                    <div className="flex items-center gap-3">
                                        <Label htmlFor="before-after-slider" className="text-xs text-muted-foreground shrink-0">
                                            Desliza para comparar
                                        </Label>
                                        <Input
                                            id="before-after-slider"
                                            type="range"
                                            min="0"
                                            max="100"
                                            value={compareSplit}
                                            onChange={(e) => setCompareSplit(Number(e.target.value))}
                                            className="accent-primary h-2"
                                        />
                                    </div>
                                </div>
                            ) : (
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                    {compareItem.originalPreviewUrl && (
                                        <div className="space-y-1">
                                            <span className="text-xs text-muted-foreground">Original</span>
                                            <div className="rounded-xl border border-white/10 bg-black/30 p-2 flex items-center justify-center">
                                                <img
                                                    src={compareItem.originalPreviewUrl}
                                                    alt="Original"
                                                    className="max-h-[50vh] max-w-full object-contain"
                                                />
                                            </div>
                                        </div>
                                    )}
                                    <div className="space-y-1">
                                        <span className="text-xs text-primary font-medium">Recorte</span>
                                        <div
                                            className="rounded-xl border border-white/10 p-2 flex items-center justify-center"
                                            style={CHECKERBOARD_STYLE}
                                        >
                                            <img
                                                src={getDataUrl(compareItem)}
                                                alt={compareItem.new_name}
                                                className="max-h-[50vh] max-w-full object-contain"
                                            />
                                        </div>
                                    </div>
                                </div>
                            )}

                            <div className="flex justify-end">
                                <Button type="button" onClick={() => downloadSingle(compareItem)}>
                                    <Download className="w-4 h-4 mr-2" />
                                    Descargar
                                </Button>
                            </div>
                        </>
                    )}
                </DialogContent>
            </Dialog>
        </div>
    );
}
