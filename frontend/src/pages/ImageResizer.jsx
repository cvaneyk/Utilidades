import { useState, useCallback, useRef } from "react";
import { Link } from "react-router-dom";
import axios from "axios";
import { toast } from "sonner";
import {
    Scaling,
    Upload,
    Download,
    X,
    Check,
    AlertCircle,
    Loader2,
    Sparkles,
    Wand2,
    Eye,
    Info,
    Scissors,
    ArrowRight,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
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

const SIZE_PRESETS = [
    { label: "1000 × 1000", w: "1000", h: "1000", hint: "Cuadrado" },
    { label: "1080 × 1080", w: "1080", h: "1080", hint: "IG Post" },
    { label: "1200 × 1200", w: "1200", h: "1200", hint: "E-commerce" },
    { label: "1080 × 1350", w: "1080", h: "1350", hint: "Vertical 4:5" },
    { label: "1920 × 1080", w: "1920", h: "1080", hint: "Full HD" },
];

const FIT_MODES = [
    {
        value: "contain",
        label: "Rellenar lienzo",
        desc: "Encaja sin deformar y rellena el sobrante (ej. 1000×500 → 1000×1000)",
        badge: "Estudio",
    },
    {
        value: "proportional",
        label: "Proporcional",
        desc: "Mantiene la proporción original sin añadir bordes",
    },
    {
        value: "cover",
        label: "Recortar (Cover)",
        desc: "Llena el tamaño exacto recortando los bordes sobrantes",
    },
    {
        value: "stretch",
        label: "Estirar",
        desc: "Fuerza ancho y alto exactos (puede deformar)",
    },
];

const FILL_MODES = [
    {
        value: "edge",
        label: "Fondo de estudio (Auto)",
        desc: "Extiende el fondo fijo y su iluminación sin cortes visibles",
    },
    {
        value: "transparent",
        label: "Transparente",
        desc: "Lienzo transparente (WebP o PNG)",
    },
    {
        value: "solid",
        label: "Color sólido",
        desc: "Rellena con un color personalizado",
    },
    {
        value: "blur",
        label: "Desenfocado (Blur)",
        desc: "Replica la imagen difuminada detrás",
    },
];

const COLOR_SWATCHES = [
    { hex: "#FFFFFF", label: "Blanco puro" },
    { hex: "#F5F5F5", label: "Estudio claro" },
    { hex: "#E5E7EB", label: "Gris suave" },
    { hex: "#111111", label: "Negro estudio" },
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

export default function ImageResizer() {
    const [files, setFiles] = useState([]);
    const [resizedImages, setResizedImages] = useState([]);
    const [loading, setLoading] = useState(false);
    const [dragging, setDragging] = useState(false);
    const [previewImage, setPreviewImage] = useState(null);
    const [statusMessage, setStatusMessage] = useState("");

    // Resize settings
    const [mode, setMode] = useState("pixel"); // "pixel" | "percentage"
    const [width, setWidth] = useState("");
    const [height, setHeight] = useState("");
    const [percentage, setPercentage] = useState("50");
    const [fitMode, setFitMode] = useState("contain"); // "contain" | "proportional" | "cover" | "stretch"
    const [fillMode, setFillMode] = useState("edge"); // "edge" | "transparent" | "solid" | "blur"
    const [bgColor, setBgColor] = useState("#FFFFFF");
    const [paddingPercent, setPaddingPercent] = useState(0);
    const [removeBg, setRemoveBg] = useState(false);
    const [quality, setQuality] = useState("85");
    const [outputFormat, setOutputFormat] = useState("WEBP");

    const fileInputRef = useRef(null);
    const widthInputRef = useRef(null);
    const heightInputRef = useRef(null);

    const handleDragOver = useCallback((e) => {
        e.preventDefault();
        setDragging(true);
    }, []);

    const handleDragLeave = useCallback((e) => {
        e.preventDefault();
        setDragging(false);
    }, []);

    const handleDrop = useCallback((e) => {
        e.preventDefault();
        setDragging(false);
        const dropped = Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith("image/"));
        if (dropped.length + files.length > 10) {
            toast.error("Máximo 10 imágenes");
            return;
        }
        setFiles((prev) => [...prev, ...dropped]);
    }, [files.length]);

    const handleFileSelect = (e) => {
        const selected = Array.from(e.target.files || []);
        if (selected.length + files.length > 10) {
            toast.error("Máximo 10 imágenes");
            return;
        }
        setFiles((prev) => [...prev, ...selected]);
        e.target.value = "";
    };

    const removeFile = (index) => setFiles((prev) => prev.filter((_, i) => i !== index));

    const applyPreset = (preset) => {
        setMode("pixel");
        setWidth(preset.w);
        setHeight(preset.h);
        if (fitMode === "proportional") {
            setFitMode("contain");
        }
    };

    const handleToggleRemoveBg = (checked) => {
        setRemoveBg(checked);
        if (checked) {
            if (fillMode === "edge") {
                setFillMode(outputFormat === "JPEG" ? "solid" : "transparent");
            }
            if (fitMode === "contain" && paddingPercent === 0) {
                setPaddingPercent(5);
            }
        }
    };

    const handleSubmit = async (e) => {
        e.preventDefault();

        if (files.length === 0) {
            toast.error("Selecciona al menos una imagen");
            return;
        }

        if (mode === "pixel") {
            const needsBothDims = fitMode === "contain" || fitMode === "cover";
            if (needsBothDims && (!width || !height)) {
                toast.error("Introduce ancho y alto para encuadrar el lienzo (ej. 1000 × 1000)");
                if (!width) widthInputRef.current?.focus();
                else heightInputRef.current?.focus();
                return;
            }
            if (!width && !height && !removeBg) {
                toast.error("Introduce al menos ancho o alto (o activa Quitar fondo)");
                widthInputRef.current?.focus();
                return;
            }
        }

        setLoading(true);
        setStatusMessage(
            removeBg
                ? "Quitando fondo con IA y redimensionando imágenes..."
                : "Procesando imágenes..."
        );

        try {
            const formData = new FormData();
            files.forEach((f) => formData.append("files", f));

            if (mode === "percentage") {
                formData.append("percentage", percentage);
                formData.append("fit_mode", "proportional");
            } else {
                if (width) formData.append("width", width);
                if (height) formData.append("height", height);
                formData.append("fit_mode", fitMode);
            }

            formData.append("fill_mode", fillMode);
            formData.append("bg_color", bgColor);
            formData.append("remove_bg", String(removeBg));
            formData.append("padding_percent", String(fitMode === "contain" && mode === "pixel" ? paddingPercent : 0));
            formData.append("quality", quality);
            formData.append("output_format", outputFormat);

            const response = await axios.post(`${API}/images/resize`, formData, {
                headers: { "Content-Type": "multipart/form-data" },
                timeout: 180000,
            });

            const results = response.data.images;
            setResizedImages(results);

            const ok = results.filter((r) => r.success).length;
            const fail = results.filter((r) => !r.success).length;
            if (fail > 0) {
                const msg = `${ok} procesadas, ${fail} errores`;
                setStatusMessage(msg);
                toast.warning(msg);
            } else {
                const msg = `${ok} imagen(es) lista(s)`;
                setStatusMessage(msg);
                toast.success(`${ok} imagen(es) procesada(s)!`);
            }
        } catch (error) {
            const detail = error.response?.data?.detail || "Error al procesar las imágenes";
            setStatusMessage(detail);
            toast.error(detail);
        } finally {
            setLoading(false);
        }
    };

    const getDataUrl = (img) => {
        const mime = MIME_MAP[img.format] || "image/webp";
        return `data:${mime};base64,${img.img_base64}`;
    };

    const downloadSingle = (img) => {
        const binary = atob(img.img_base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        const blob = new Blob([bytes], { type: MIME_MAP[img.format] || "image/webp" });
        saveAs(blob, img.new_name);
    };

    const downloadAll = async () => {
        const successful = resizedImages.filter((img) => img.success);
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
            zip.file(img.new_name, new Blob([bytes], { type: MIME_MAP[img.format] || "image/webp" }));
        });
        const blob = await zip.generateAsync({ type: "blob" });
        saveAs(blob, "imagenes-redimensionadas.zip");
    };

    const formatSize = (bytes) => {
        if (bytes < 1024) return `${bytes} B`;
        if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
        return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
    };

    const showCanvasFillOptions = mode === "pixel" && fitMode === "contain";
    const showColorPicker =
        (showCanvasFillOptions && (fillMode === "solid" || (fillMode === "transparent" && outputFormat === "JPEG"))) ||
        (removeBg && (fillMode === "solid" || outputFormat === "JPEG"));
    const jpegTransparencyWarning =
        outputFormat === "JPEG" && ((showCanvasFillOptions && fillMode === "transparent") || (removeBg && fillMode !== "solid"));

    return (
        <div className="animate-in space-y-6">
            <div className="flex items-center gap-3 mb-8 mt-8">
                <div className="w-12 h-12 rounded-xl bg-gradient-to-br from-violet-500 to-purple-400 flex items-center justify-center">
                    <Scaling className="w-6 h-6 text-white" />
                </div>
                <div>
                    <h1 className="text-3xl font-bold tracking-tight">Redimensionar Imagen</h1>
                    <p className="text-muted-foreground">
                        Cambia el tamaño, extiende fondos de estudio sin deformar o quita el fondo con IA
                    </p>
                </div>
            </div>

            <form onSubmit={handleSubmit} className="max-w-4xl mx-auto space-y-6" aria-label="Configuración de redimensionado de imágenes">
                {/* Tip banner linking to Subject Cutout */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-xl border border-emerald-500/20 bg-gradient-to-r from-emerald-500/10 via-cyan-500/5 to-transparent">
                    <div className="flex items-start gap-3">
                        <div className="w-9 h-9 rounded-lg bg-emerald-500/20 flex items-center justify-center shrink-0 mt-0.5">
                            <Scissors className="w-4 h-4 text-emerald-300" />
                        </div>
                        <div className="text-sm">
                            <p className="font-medium text-foreground">
                                ¿Necesitas recortar un sujeto antes de redimensionar?
                            </p>
                            <p className="text-xs text-muted-foreground mt-0.5">
                                Si buscas máxima precisión (pelo, bordes complejos) o elegir qué objeto recortar haciendo clic, hazlo primero en{" "}
                                <strong className="text-foreground">Recortar Sujeto</strong> y luego vuelve aquí para ajustar el tamaño.
                            </p>
                        </div>
                    </div>
                    <Button asChild size="sm" variant="outline" className="shrink-0 bg-emerald-500/10 border-emerald-500/30 hover:bg-emerald-500/20 text-emerald-200">
                        <Link to="/subject-cutout">
                            Ir a Recortar Sujeto
                            <ArrowRight className="w-3.5 h-3.5 ml-1.5" />
                        </Link>
                    </Button>
                </div>

                {/* Settings */}
                <Card className="bg-card/40 backdrop-blur-md border-white/5">
                    <CardHeader>
                        <CardTitle className="text-lg">Configuración</CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-6">
                        {/* Mode tabs */}
                        <div>
                            <Label className="mb-2 block">Modo de redimensionado</Label>
                            <Tabs value={mode} onValueChange={setMode}>
                                <TabsList className="bg-muted/50">
                                    <TabsTrigger value="pixel">Por píxeles</TabsTrigger>
                                    <TabsTrigger value="percentage">Por porcentaje</TabsTrigger>
                                </TabsList>
                            </Tabs>
                        </div>

                        {mode === "pixel" ? (
                            <div className="space-y-5">
                                {/* Quick presets */}
                                <div className="space-y-2">
                                    <Label className="text-xs uppercase tracking-wider text-muted-foreground">
                                        Tamaños rápidos
                                    </Label>
                                    <div className="flex flex-wrap gap-2">
                                        {SIZE_PRESETS.map((preset) => {
                                            const active = width === preset.w && height === preset.h;
                                            return (
                                                <Button
                                                    key={preset.label}
                                                    type="button"
                                                    variant={active ? "default" : "outline"}
                                                    size="sm"
                                                    onClick={() => applyPreset(preset)}
                                                    className={
                                                        active
                                                            ? "h-8 text-xs"
                                                            : "h-8 text-xs bg-black/20 border-white/10 hover:bg-white/10"
                                                    }
                                                >
                                                    <span>{preset.label}</span>
                                                    <span className="ml-1.5 opacity-65 text-[11px]">{preset.hint}</span>
                                                </Button>
                                            );
                                        })}
                                    </div>
                                </div>

                                {/* Dimensions */}
                                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                    <div className="space-y-1.5">
                                        <Label htmlFor="width-input">Ancho (px)</Label>
                                        <Input
                                            ref={widthInputRef}
                                            id="width-input"
                                            name="width"
                                            type="number"
                                            inputMode="numeric"
                                            placeholder="ej. 1000"
                                            value={width}
                                            onChange={(e) => setWidth(e.target.value)}
                                            className="bg-black/20 border-white/10"
                                            min="1"
                                            max="8000"
                                        />
                                    </div>
                                    <div className="space-y-1.5">
                                        <Label htmlFor="height-input">
                                            Alto (px)
                                            {fitMode === "proportional" && width && !height && (
                                                <span className="text-xs text-muted-foreground ml-2">(auto por ratio)</span>
                                            )}
                                        </Label>
                                        <Input
                                            ref={heightInputRef}
                                            id="height-input"
                                            name="height"
                                            type="number"
                                            inputMode="numeric"
                                            placeholder="ej. 1000"
                                            value={height}
                                            onChange={(e) => setHeight(e.target.value)}
                                            className="bg-black/20 border-white/10"
                                            min="1"
                                            max="8000"
                                        />
                                    </div>
                                </div>

                                {/* Fit Mode radio group */}
                                <fieldset className="space-y-2.5">
                                    <legend className="text-sm font-medium">Modo de ajuste al tamaño</legend>
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                                        {FIT_MODES.map((opt) => {
                                            const checked = fitMode === opt.value;
                                            return (
                                                <label
                                                    key={opt.value}
                                                    htmlFor={`fit-${opt.value}`}
                                                    className={`flex items-start gap-3 p-3 rounded-xl border cursor-pointer transition-all focus-within:ring-2 focus-within:ring-ring ${
                                                        checked
                                                            ? "bg-primary/10 border-primary/50"
                                                            : "bg-black/20 border-white/10 hover:border-white/20"
                                                    }`}
                                                >
                                                    <input
                                                        id={`fit-${opt.value}`}
                                                        type="radio"
                                                        name="fit_mode"
                                                        value={opt.value}
                                                        checked={checked}
                                                        onChange={() => setFitMode(opt.value)}
                                                        className="mt-1 accent-primary"
                                                    />
                                                    <div className="min-w-0">
                                                        <div className="flex items-center gap-2">
                                                            <span className="text-sm font-medium">{opt.label}</span>
                                                            {opt.badge && (
                                                                <span className="text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded bg-primary/20 text-primary font-semibold">
                                                                    {opt.badge}
                                                                </span>
                                                            )}
                                                        </div>
                                                        <p className="text-xs text-muted-foreground mt-0.5">{opt.desc}</p>
                                                    </div>
                                                </label>
                                            );
                                        })}
                                    </div>
                                </fieldset>
                            </div>
                        ) : (
                            <div className="space-y-1.5">
                                <Label htmlFor="percentage-input">Porcentaje del tamaño original</Label>
                                <div className="flex items-center gap-3">
                                    <Input
                                        id="percentage-input"
                                        name="percentage"
                                        type="number"
                                        inputMode="numeric"
                                        value={percentage}
                                        onChange={(e) => setPercentage(e.target.value)}
                                        className="bg-black/20 border-white/10 w-32"
                                        min="1"
                                        max="200"
                                    />
                                    <span className="text-muted-foreground">%</span>
                                    <span className="text-xs text-muted-foreground">
                                        {Number(percentage) < 100
                                            ? `Reducción del ${100 - Number(percentage)}%`
                                            : Number(percentage) > 100
                                            ? `Aumento del ${Number(percentage) - 100}%`
                                            : "Sin cambio"}
                                    </span>
                                </div>
                            </div>
                        )}

                        {/* AI Background Removal Toggle */}
                        <div className="p-4 rounded-xl border border-white/10 bg-gradient-to-r from-violet-500/10 via-purple-500/5 to-transparent space-y-2">
                            <div className="flex items-center justify-between gap-4">
                                <div className="flex items-start gap-3">
                                    <div className="w-9 h-9 rounded-lg bg-violet-500/20 flex items-center justify-center shrink-0 mt-0.5">
                                        <Wand2 className="w-4 h-4 text-violet-300" />
                                    </div>
                                    <div>
                                        <Label htmlFor="remove-bg-switch" className="text-sm font-semibold cursor-pointer flex items-center gap-2">
                                            Quitar fondo con IA
                                            <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/20">
                                                Gratis · Local
                                            </span>
                                        </Label>
                                        <p className="text-xs text-muted-foreground mt-0.5">
                                            Recorta el objeto automáticamente (IS-Net) y lo centra en el lienzo. Úsalo con fondo transparente o color sólido.
                                        </p>
                                    </div>
                                </div>
                                <Switch
                                    id="remove-bg-switch"
                                    checked={removeBg}
                                    onCheckedChange={handleToggleRemoveBg}
                                    aria-describedby="remove-bg-desc"
                                />
                            </div>
                            <span id="remove-bg-desc" className="sr-only">
                                Elimina el fondo de la imagen con inteligencia artificial local antes de encuadrar.
                            </span>
                        </div>

                        {/* Canvas Fill Options (shown when contain mode is active, or solid/transparent selector when removeBg is active) */}
                        {showCanvasFillOptions && (
                            <div className="p-4 rounded-xl bg-muted/20 border border-white/10 space-y-4">
                                <fieldset className="space-y-2.5">
                                    <legend className="text-sm font-medium flex items-center gap-2">
                                        <Sparkles className="w-4 h-4 text-primary" />
                                        Tipo de relleno del espacio sobrante
                                    </legend>
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                                        {FILL_MODES.map((opt) => {
                                            const disabled = removeBg && opt.value === "edge";
                                            const checked = fillMode === opt.value;
                                            return (
                                                <label
                                                    key={opt.value}
                                                    htmlFor={`fill-${opt.value}`}
                                                    className={`flex items-start gap-3 p-3 rounded-lg border transition-all focus-within:ring-2 focus-within:ring-ring ${
                                                        disabled
                                                            ? "opacity-45 cursor-not-allowed bg-black/10 border-white/5"
                                                            : checked
                                                            ? "bg-primary/10 border-primary/50 cursor-pointer"
                                                            : "bg-black/20 border-white/10 hover:border-white/20 cursor-pointer"
                                                    }`}
                                                >
                                                    <input
                                                        id={`fill-${opt.value}`}
                                                        type="radio"
                                                        name="fill_mode"
                                                        value={opt.value}
                                                        checked={checked}
                                                        disabled={disabled}
                                                        onChange={() => setFillMode(opt.value)}
                                                        className="mt-1 accent-primary"
                                                    />
                                                    <div>
                                                        <span className="text-sm font-medium block">{opt.label}</span>
                                                        <span className="text-xs text-muted-foreground">
                                                            {disabled
                                                                ? "No aplica si quitas el fondo con IA"
                                                                : opt.desc}
                                                        </span>
                                                    </div>
                                                </label>
                                            );
                                        })}
                                    </div>
                                </fieldset>

                                {/* Padding slider */}
                                <div className="space-y-1.5 pt-2 border-t border-white/5">
                                    <div className="flex items-center justify-between">
                                        <Label htmlFor="padding-input">Margen interior ({paddingPercent}%)</Label>
                                        <span className="text-xs text-muted-foreground">
                                            {paddingPercent === 0
                                                ? "Sin margen extra"
                                                : `Deja ${paddingPercent}% de aire en cada borde`}
                                        </span>
                                    </div>
                                    <Input
                                        id="padding-input"
                                        name="padding_percent"
                                        type="range"
                                        min="0"
                                        max="30"
                                        step="1"
                                        value={paddingPercent}
                                        onChange={(e) => setPaddingPercent(Number(e.target.value))}
                                        className="accent-primary h-2"
                                    />
                                </div>
                            </div>
                        )}

                        {/* Background choice when removeBg is active outside contain mode */}
                        {removeBg && !showCanvasFillOptions && (
                            <div className="p-4 rounded-xl bg-muted/20 border border-white/10 space-y-3">
                                <fieldset className="space-y-2">
                                    <legend className="text-sm font-medium">Fondo tras recortar con IA</legend>
                                    <div className="flex flex-wrap gap-3">
                                        <label
                                            htmlFor="rmbg-transparent"
                                            className={`flex items-center gap-2 px-3 py-2 rounded-lg border cursor-pointer text-sm ${
                                                fillMode !== "solid"
                                                    ? "bg-primary/10 border-primary/50"
                                                    : "bg-black/20 border-white/10"
                                            }`}
                                        >
                                            <input
                                                id="rmbg-transparent"
                                                type="radio"
                                                name="rmbg_bg"
                                                checked={fillMode !== "solid"}
                                                onChange={() => setFillMode("transparent")}
                                                className="accent-primary"
                                            />
                                            Transparente
                                        </label>
                                        <label
                                            htmlFor="rmbg-solid"
                                            className={`flex items-center gap-2 px-3 py-2 rounded-lg border cursor-pointer text-sm ${
                                                fillMode === "solid"
                                                    ? "bg-primary/10 border-primary/50"
                                                    : "bg-black/20 border-white/10"
                                            }`}
                                        >
                                            <input
                                                id="rmbg-solid"
                                                type="radio"
                                                name="rmbg_bg"
                                                checked={fillMode === "solid"}
                                                onChange={() => setFillMode("solid")}
                                                className="accent-primary"
                                            />
                                            Color sólido
                                        </label>
                                    </div>
                                </fieldset>
                            </div>
                        )}

                        {/* Color picker when solid fill or JPEG matte is used */}
                        {showColorPicker && (
                            <div className="p-4 rounded-xl bg-black/20 border border-white/10 space-y-3">
                                <Label htmlFor="bg-color-hex">
                                    {outputFormat === "JPEG" && fillMode !== "solid"
                                        ? "Color de fondo (JPEG no soporta transparencia)"
                                        : "Color de fondo"}
                                </Label>
                                <div className="flex flex-wrap items-center gap-3">
                                    <input
                                        id="bg-color-picker"
                                        type="color"
                                        value={/^#[0-9a-fA-F]{6}$/.test(bgColor) ? bgColor : "#FFFFFF"}
                                        onChange={(e) => setBgColor(e.target.value.toUpperCase())}
                                        aria-label="Selector visual de color de fondo"
                                        className="h-9 w-12 rounded cursor-pointer bg-transparent border border-white/15 p-0.5"
                                    />
                                    <Input
                                        id="bg-color-hex"
                                        name="bg_color"
                                        type="text"
                                        value={bgColor}
                                        onChange={(e) => setBgColor(e.target.value)}
                                        placeholder="#FFFFFF"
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
                                                aria-label={`Usar ${swatch.label} (${swatch.hex})`}
                                                className={`w-7 h-7 rounded-md border transition-transform hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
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

                        {jpegTransparencyWarning && (
                            <div className="flex items-start gap-2.5 p-3 rounded-lg bg-amber-500/10 border border-amber-500/25 text-xs text-amber-200">
                                <Info className="w-4 h-4 shrink-0 mt-0.5" />
                                <span>
                                    El formato <strong>JPEG</strong> no admite transparencia; el fondo se rellenará con{" "}
                                    <code className="font-mono">{bgColor}</code>. Elige <strong>WebP</strong> o{" "}
                                    <strong>PNG</strong> si quieres mantener fondo transparente.
                                </span>
                            </div>
                        )}

                        {/* Output format & quality */}
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-3 border-t border-white/5">
                            <div className="space-y-1.5">
                                <Label htmlFor="output-format-trigger">Formato de salida</Label>
                                <Select value={outputFormat} onValueChange={setOutputFormat}>
                                    <SelectTrigger id="output-format-trigger" className="bg-black/20 border-white/10">
                                        <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="WEBP">WebP (recomendado · admite transparencia)</SelectItem>
                                        <SelectItem value="PNG">PNG (sin pérdida · admite transparencia)</SelectItem>
                                        <SelectItem value="JPEG">JPEG (sin transparencia)</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                            {outputFormat !== "PNG" && (
                                <div className="space-y-1.5">
                                    <Label htmlFor="quality-input">Calidad ({quality}%)</Label>
                                    <Input
                                        id="quality-input"
                                        name="quality"
                                        type="range"
                                        min="1"
                                        max="100"
                                        value={quality}
                                        onChange={(e) => setQuality(e.target.value)}
                                        className="accent-primary h-2 mt-3"
                                    />
                                </div>
                            )}
                        </div>
                    </CardContent>
                </Card>

                {/* Upload */}
                <Card className="bg-card/40 backdrop-blur-md border-white/5">
                    <CardContent className="pt-6">
                        <div
                            role="button"
                            tabIndex={0}
                            className={`drop-zone text-center cursor-pointer transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                                dragging ? "dragging" : ""
                            }`}
                            onDragOver={handleDragOver}
                            onDragLeave={handleDragLeave}
                            onDrop={handleDrop}
                            onClick={() => fileInputRef.current?.click()}
                            onKeyDown={(e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                    e.preventDefault();
                                    fileInputRef.current?.click();
                                }
                            }}
                        >
                            <Upload className="w-10 h-10 mx-auto mb-3 text-muted-foreground" />
                            <p className="font-medium">Arrastra imágenes aquí o haz clic para seleccionar</p>
                            <p className="text-sm text-muted-foreground mt-1">
                                JPG, PNG, WebP, GIF — hasta 10 imágenes, 10MB cada una
                            </p>
                            <input
                                ref={fileInputRef}
                                id="image-resizer-input"
                                type="file"
                                accept="image/*"
                                multiple
                                className="sr-only"
                                onChange={handleFileSelect}
                            />
                        </div>

                        {files.length > 0 && (
                            <div className="mt-4 space-y-2">
                                {files.map((file, i) => (
                                    <div key={`${file.name}-${i}`} className="flex items-center justify-between p-3 bg-muted/30 rounded-lg">
                                        <span className="text-sm truncate flex-1">{file.name}</span>
                                        <span className="text-xs text-muted-foreground mx-3">{formatSize(file.size)}</span>
                                        <Button
                                            type="button"
                                            variant="ghost"
                                            size="icon"
                                            className="h-7 w-7"
                                            onClick={() => removeFile(i)}
                                            aria-label={`Quitar ${file.name}`}
                                        >
                                            <X className="w-4 h-4" />
                                        </Button>
                                    </div>
                                ))}
                                <Button
                                    type="submit"
                                    disabled={loading}
                                    className="w-full h-11 font-semibold mt-2 glow-accent"
                                >
                                    {loading ? (
                                        <>
                                            <Loader2 className="w-5 h-5 mr-2 animate-spin" />
                                            {removeBg ? "Quitando fondo y procesando..." : "Procesando..."}
                                        </>
                                    ) : (
                                        <>
                                            <Scaling className="w-5 h-5 mr-2" />
                                            Procesar {files.length} imagen(es)
                                        </>
                                    )}
                                </Button>
                            </div>
                        )}
                    </CardContent>
                </Card>

                <div role="status" aria-live="polite" className="sr-only">
                    {statusMessage}
                </div>

                {/* Results */}
                {resizedImages.length > 0 && (
                    <Card className="bg-card/40 backdrop-blur-md border-white/5">
                        <CardHeader>
                            <div className="flex items-center justify-between">
                                <CardTitle className="text-lg">Resultados</CardTitle>
                                {resizedImages.some((r) => r.success) && (
                                    <Button type="button" size="sm" onClick={downloadAll}>
                                        <Download className="w-4 h-4 mr-2" />
                                        Descargar todo
                                    </Button>
                                )}
                            </div>
                        </CardHeader>
                        <CardContent className="space-y-3">
                            {resizedImages.map((img, i) => (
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
                                                    onClick={() => setPreviewImage(img)}
                                                    className="relative w-16 h-16 rounded-lg overflow-hidden border border-white/10 shrink-0 group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                                    style={CHECKERBOARD_STYLE}
                                                    title="Ver vista previa ampliada"
                                                    aria-label={`Ampliar vista previa de ${img.new_name}`}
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
                                                    size="icon"
                                                    onClick={() => setPreviewImage(img)}
                                                    title="Vista previa"
                                                    aria-label={`Vista previa de ${img.new_name}`}
                                                >
                                                    <Eye className="w-4 h-4" />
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

            {/* Full preview modal */}
            <Dialog open={!!previewImage} onOpenChange={(open) => !open && setPreviewImage(null)}>
                <DialogContent className="max-w-2xl bg-card border-white/10">
                    {previewImage && (
                        <>
                            <DialogHeader>
                                <DialogTitle className="truncate pr-6">{previewImage.new_name}</DialogTitle>
                                <DialogDescription>
                                    {previewImage.original_size} → {previewImage.new_size} ·{" "}
                                    {formatSize(previewImage.size_bytes)} · {previewImage.format}
                                </DialogDescription>
                            </DialogHeader>
                            <div
                                className="rounded-xl overflow-hidden border border-white/10 flex items-center justify-center max-h-[65vh] p-2"
                                style={CHECKERBOARD_STYLE}
                            >
                                <img
                                    src={getDataUrl(previewImage)}
                                    alt={previewImage.new_name}
                                    className="max-w-full max-h-[60vh] object-contain"
                                />
                            </div>
                            <div className="flex justify-end">
                                <Button type="button" onClick={() => downloadSingle(previewImage)}>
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
