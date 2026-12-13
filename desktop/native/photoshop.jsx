var C = charIDToTypeID;
var S = stringIDToTypeID;
var SRGB = "sRGB IEC61966-2.1";

function stringify(value) {
    if (value === null || typeof value === "undefined") return "null";
    if (typeof value === "string") {
        return '"' + value.replace(/["\\\x00-\x1f]/g, function (character) {
            if (character === '"' || character === "\\") return "\\" + character;
            return "\\u" + ("0000" + character.charCodeAt(0).toString(16)).slice(-4);
        }) + '"';
    }
    if (typeof value !== "object") return String(value);
    var parts = [];
    if (value instanceof Array) {
        for (var i = 0; i < value.length; i++) parts.push(stringify(value[i]));
        return "[" + parts.join(",") + "]";
    }
    for (var key in value) {
        if (value.hasOwnProperty(key)) parts.push(stringify(key) + ":" + stringify(value[key]));
    }
    return "{" + parts.join(",") + "}";
}

function fail(code, message) {
    var error = new Error(message);
    error.code = code;
    throw error;
}

function px(value) { return Number(value.as("px")); }

function bounds(values) {
    var x = Math.floor(px(values[0]));
    var y = Math.floor(px(values[1]));
    var width = Math.ceil(px(values[2])) - x;
    var height = Math.ceil(px(values[3])) - y;
    return { x: x, y: y, width: width, height: height };
}

function activeId(type) {
    var ref = new ActionReference();
    ref.putEnumerated(S(type), C("Ordn"), C("Trgt"));
    return executeActionGet(ref).getInteger(S(type + "ID"));
}

function selectionBounds(doc) {
    try { return bounds(doc.selection.bounds); }
    catch (_) { return null; }
}

function snapshot(doc) {
    var layer = doc.activeLayer;
    var depth = String(doc.bitsPerChannel);
    var bits = 8;
    if (depth === "BitsPerChannelType.SIXTEEN") bits = 16;
    if (depth === "BitsPerChannelType.THIRTYTWO") bits = 32;
    return {
        id: activeId("document"),
        name: doc.name,
        width: px(doc.width),
        height: px(doc.height),
        layerIds: [activeId("layer")],
        selection: selectionBounds(doc),
        activeLayerBounds: bounds(layer.bounds),
        rgb: doc.mode === DocumentMode.RGB,
        depth: bits
    };
}

function intersection(area, document) {
    var x = Math.max(0, area.x);
    var y = Math.max(0, area.y);
    var right = Math.min(document.width, area.x + area.width);
    var bottom = Math.min(document.height, area.y + area.height);
    if (right <= x || bottom <= y) fail("PS_BOUNDS", "当前取图范围没有可用像素。");
    return { x: x, y: y, width: right - x, height: bottom - y };
}

function crop(doc, area) {
    if (area.x === 0 && area.y === 0 &&
        area.width === px(doc.width) && area.height === px(doc.height)) return;
    doc.crop([area.x, area.y, area.x + area.width, area.y + area.height]);
}

function normalize(doc, keep16) {
    if (doc.mode !== DocumentMode.RGB) doc.changeMode(ChangeMode.RGB);
    var profile = "";
    try { profile = doc.colorProfileName; } catch (_) {}
    if (profile && profile !== SRGB) doc.convertProfile(SRGB, Intent.RELATIVECOLORIMETRIC, true, false);
    if (String(doc.bitsPerChannel) === "BitsPerChannelType.THIRTYTWO")
        fail("PS_DEPTH", "桌面版 Photoshop 联动目前支持 8 位和 16 位文档。");
    if (!keep16) doc.bitsPerChannel = BitsPerChannelType.EIGHT;
}

function png(doc, path) {
    var options = new PNGSaveOptions();
    options.interlaced = false;
    doc.saveAs(new File(path), options, true, Extension.LOWERCASE);
}

function fill(doc, gray) {
    var color = new SolidColor();
    color.rgb.red = color.rgb.green = color.rgb.blue = gray;
    doc.selection.fill(color, ColorBlendMode.NORMAL, 100, false);
}

function keepOnly(layer) {
    var branch = layer;
    while (branch && branch.typename !== "Document") {
        var siblings = branch.parent.layers;
        for (var i = 0; i < siblings.length; i++)
            siblings[i].visible = siblings[i] === branch || siblings[i].id === branch.id;
        branch.visible = true;
        branch = branch.parent;
    }
}

function transferMask(copy, fromLayer) {
    var command = new ActionDescriptor();
    var selection = new ActionReference();
    if (fromLayer) selection.putEnumerated(C("Chnl"), C("Chnl"), C("Msk "));
    else selection.putProperty(C("Chnl"), C("fsel"));
    command.putReference(C("null"), selection);
    var destination = new ActionReference();
    destination.putName(C("Dcmn"), copy.name);
    command.putReference(C("T   "), destination);
    var name = "Comfdex Mask " + new Date().getTime();
    command.putString(C("Nm  "), name);
    try { executeAction(C("Dplc"), command, DialogModes.NO); }
    catch (_) {
        fail("PS_MASK", fromLayer
            ? "无法读取当前图层的像素蒙版，请检查该图层是否有蒙版。"
            : "无法读取 Photoshop 选区遮罩。");
    }
    return name;
}

function capture(config) {
    if (!app.documents.length) fail("PS_DOCUMENT", "请先打开 Photoshop 文档。");
    var original = app.activeDocument;
    var source = snapshot(original);
    var full = { x: 0, y: 0, width: source.width, height: source.height };
    if (config.requireSelection && !source.selection)
        fail("PS_SELECTION", "请先在 Photoshop 框选要处理的区域。");
    var options = config.options;
    var selected = source.selection || full;
    if (options.range === "layer" || (options.range === "auto" && options.kind === "layer"))
        selected = source.activeLayerBounds;
    if (options.range === "document" || (options.range === "auto" && options.kind === "document"))
        selected = full;
    var area = config.area || intersection(selected, source);
    if (area.width * area.height > 100000000)
        fail("PS_BOUNDS", "取图范围超过 1 亿像素，请缩小选区。");
    var copy;
    try {
        copy = original.duplicate("Comfdex Pixel Transfer " + new Date().getTime(), options.kind !== "layer");
        var fromLayer = options.mask === "layer-mask";
        var alpha;
        if (fromLayer || (options.mask === "selection" && source.selection)) {
            app.activeDocument = original;
            var channel = transferMask(copy, fromLayer);
            app.activeDocument = copy;
            alpha = copy.channels.getByName(channel);
            copy.activeChannels = copy.componentChannels;
        }
        app.activeDocument = copy;
        if (options.kind === "layer") keepOnly(copy.activeLayer);
        normalize(copy, config.keep16);
        crop(copy, area);
        png(copy, config.image);
        if (alpha) {
            copy.activeChannels = copy.componentChannels;
            var maskLayer = copy.artLayers.add();
            if (maskLayer.id !== copy.layers[0].id)
                maskLayer.move(copy.layers[0], ElementPlacement.PLACEBEFORE);
            copy.activeLayer = maskLayer;
            copy.selection.selectAll();
            fill(copy, 0);
            copy.selection.load(alpha);
            fill(copy, 255);
            copy.selection.deselect();
            alpha.remove();
            copy.bitsPerChannel = BitsPerChannelType.EIGHT;
            png(copy, config.mask);
        }
        return { document: source, region: area, mask: !!alpha };
    } finally {
        if (copy) copy.close(SaveOptions.DONOTSAVECHANGES);
        app.activeDocument = original;
    }
}

function findDocument(wanted) {
    for (var i = 0; i < app.documents.length; i++) {
        var doc = app.documents[i];
        app.activeDocument = doc;
        if (activeId("document") !== wanted.id) continue;
        if (px(doc.width) !== wanted.width || px(doc.height) !== wanted.height) break;
        return doc;
    }
    fail("PS_DOCUMENT_CHANGED", "取图时的原文档已关闭或尺寸已改变，结果已保留。");
}

function curveData(adjustments) {
    var type = new ActionDescriptor();
    type.putEnumerated(S("presetKind"), S("presetKindType"), S("presetKindCustom"));
    var list = new ActionList();
    for (var i = 0; i < adjustments.length; i++) {
        var curve = new ActionDescriptor();
        var channel = new ActionReference();
        channel.putEnumerated(C("Chnl"), C("Chnl"), C(adjustments[i].channel));
        curve.putReference(C("Chnl"), channel);
        var points = new ActionList();
        for (var j = 0; j < adjustments[i].points.length; j++) {
            var point = new ActionDescriptor();
            point.putDouble(C("Hrzn"), adjustments[i].points[j].horizontal);
            point.putDouble(C("Vrtc"), adjustments[i].points[j].vertical);
            points.putObject(C("Pnt "), point);
        }
        curve.putList(C("Crv "), points);
        list.putObject(C("CrvA"), curve);
    }
    type.putList(C("Adjs"), list);
    return type;
}

function adjustment(doc, resultGroup, plan, pixelId) {
    var command = new ActionDescriptor();
    var target = new ActionReference();
    target.putClass(C("AdjL"));
    command.putReference(C("null"), target);
    var layer = new ActionDescriptor();
    layer.putString(C("Nm  "), "耀AI · 自然校色 · " + plan.name + " [T" + pixelId + "]");
    var type = new ActionDescriptor();
    if (plan.kind === "curves") {
        layer.putObject(C("Type"), C("Crvs"), curveData(plan.adjustments));
    } else if (plan.kind === "balance") {
        var names = ["shadowLevels", "midtoneLevels", "highlightLevels"];
        for (var index = 0; index < names.length; index++) {
            var levels = new ActionList();
            for (var channel = 0; channel < 3; channel++)
                levels.putInteger(index === 1 ? plan.levels[channel] : 0);
            type.putList(S(names[index]), levels);
        }
        type.putBoolean(S("preserveLuminosity"), true);
        layer.putObject(C("Type"), S("colorBalance"), type);
    } else {
        type.putInteger(S("brightness"), plan.brightness);
        type.putInteger(S("contrast"), plan.contrast);
        type.putBoolean(S("useLegacy"), false);
        layer.putObject(C("Type"), S("brightnessEvent"), type);
    }
    command.putObject(C("Usng"), C("AdjL"), layer);
    executeAction(C("Mk  "), command, DialogModes.NO);
    var id = activeId("layer");
    if (id === pixelId) fail("PS_WRITE", "未能创建自然校色调整层。");
    if (plan.kind === "curves") {
        var set = new ActionDescriptor();
        var active = new ActionReference();
        active.putEnumerated(C("AdjL"), C("Ordn"), C("Trgt"));
        set.putReference(C("null"), active);
        set.putObject(C("T   "), C("Crvs"), curveData(plan.adjustments));
        executeAction(C("setd"), set, DialogModes.NO);
    }
    doc.activeLayer.opacity = plan.opacity;
    if (plan.blend === "color") doc.activeLayer.blendMode = BlendMode.COLORBLEND;
    else doc.activeLayer.blendMode = BlendMode.LUMINOSITY;
    if (doc.activeLayer.parent.id !== resultGroup.id)
        doc.activeLayer.move(resultGroup, ElementPlacement.INSIDE);
    return id;
}

var writeTask;

function doWrite() {
    var task = writeTask;
    var selection;
    if (selectionBounds(task.document)) {
        selection = task.document.channels.add();
        task.document.selection.store(selection);
        task.document.activeChannels = task.document.componentChannels;
        task.document.selection.deselect();
    }
    try {
        app.activeDocument = task.input;
        var oldBounds = bounds(task.input.activeLayer.bounds);
        var art = task.input.activeLayer.duplicate(task.document, ElementPlacement.PLACEATBEGINNING);
        app.activeDocument = task.document;
        var top = task.document.layers[0];
        if (art.id !== top.id) art.move(top, ElementPlacement.PLACEBEFORE);
        task.document.activeLayer = art;
        art.name = task.config.name;
        var current = bounds(art.bounds);
        art.translate(task.config.bounds.x + oldBounds.x - current.x,
            task.config.bounds.y + oldBounds.y - current.y);
        var resultGroup;
        if (task.config.adjustments.length) {
            resultGroup = task.document.layerSets.add();
            resultGroup.name = task.config.name;
            // A Normal group limits the editable adjustments to this result.
            resultGroup.blendMode = BlendMode.NORMAL;
            art.move(resultGroup, ElementPlacement.INSIDE);
            task.document.activeLayer = art;
        }
        task.layerId = activeId("layer");
        task.colorIds = [];
        for (var i = 0; i < task.config.adjustments.length; i++)
            task.colorIds.push(adjustment(task.document, resultGroup, task.config.adjustments[i], task.layerId));
    } finally {
        if (selection) {
            app.activeDocument = task.document;
            task.document.selection.load(selection);
            selection.remove();
        }
    }
    if (!task.config.selectAdjustment && task.colorIds.length) {
        var select = new ActionDescriptor();
        var target = new ActionReference();
        target.putIdentifier(C("Lyr "), task.layerId);
        select.putReference(C("null"), target);
        select.putBoolean(C("MkVs"), false);
        executeAction(C("slct"), select, DialogModes.NO);
    }
}

function writeInHistory() {
    try { doWrite(); }
    catch (error) { writeTask.failure = error; }
}

function write(config) {
    var previous = app.documents.length ? app.activeDocument : null;
    var input, destination, before;
    try {
        destination = findDocument(config.document);
        input = app.open(new File(config.image));
        var depth = String(destination.bitsPerChannel);
        if (String(input.bitsPerChannel) !== depth) {
            if (depth === "BitsPerChannelType.SIXTEEN") input.bitsPerChannel = BitsPerChannelType.SIXTEEN;
            else if (depth === "BitsPerChannelType.EIGHT") input.bitsPerChannel = BitsPerChannelType.EIGHT;
            else fail("PS_DEPTH", "桌面版 Photoshop 联动目前支持 8 位和 16 位文档。");
        }
        app.activeDocument = destination;
        before = destination.activeHistoryState;
        writeTask = { config: config, input: input, document: destination };
        destination.suspendHistory(config.name, "writeInHistory()");
        if (writeTask.failure) throw writeTask.failure;
        if (!writeTask.layerId || writeTask.colorIds.length !== config.adjustments.length)
            fail("PS_WRITE", "Photoshop 未完成回贴，结果已保留。");
        return { layerId: writeTask.layerId, colorIds: writeTask.colorIds };
    } catch (error) {
        if (before) {
            try { app.activeDocument = destination; destination.activeHistoryState = before; }
            catch (rollback) {
                fail("PS_ROLLBACK", "回贴及撤销未完成，请检查 Photoshop 图层。");
            }
        }
        if (error.code) throw error;
        fail("PS_WRITE", "Photoshop 回贴失败，结果已保留。" + error.message);
    } finally {
        writeTask = null;
        if (input) input.close(SaveOptions.DONOTSAVECHANGES);
        if (previous) app.activeDocument = previous;
    }
}

// History snapshots are history commands themselves. Do not nest a history
// selection inside suspendHistory (it would invalidate the state being selected).
function agentSnapshot(config) {
    var a = config.args, ref = new ActionReference(), d = new ActionDescriptor();
    if (config.action === "snapshot_create") {
        if (!app.documents.length) return null;
        if (config.documentId !== undefined && activeId("document") !== config.documentId)
            fail("PS_DOCUMENT_CHANGED", "活动文档已切换，请回到本轮原文档。");
        ref.putClass(C("SnpS"));
        d.putReference(C("null"), ref);
        var from = new ActionReference();
        from.putProperty(C("HstS"), C("CrnH"));
        d.putReference(C("From"), from);
        d.putString(C("Nm  "), a.snapshotName);
        d.putEnumerated(C("Usng"), C("HstS"), C("FllD"));
        executeAction(C("Mk  "), d, DialogModes.NO);
        return {documentId:activeId("document"), documentName:app.activeDocument.name, snapshotName:a.snapshotName};
    }
    var previous = app.documents.length ? app.activeDocument : null;
    for (var i = 0; i < app.documents.length; i++) {
        app.activeDocument = app.documents[i];
        if (activeId("document") !== a.documentId) continue;
        try {
            ref.putName(C("SnpS"), a.snapshotName);
            d.putReference(C("null"), ref);
            executeAction(C("slct"), d, DialogModes.NO);
            return {restored:true, documentId:a.documentId, snapshotName:a.snapshotName};
        } catch (_) {
            if (previous) app.activeDocument = previous;
            fail("PS_SNAPSHOT", "找不到此轮的历史快照，可能已清除历史或重新打开文档。");
        }
    }
    if (previous) app.activeDocument = previous;
    fail("PS_DOCUMENT", "此轮对应的 Photoshop 文档已关闭，无法回退。");
}

function safeRead(read, fallback) {
    try { var v = read(); return v === undefined ? fallback : v; }
    catch (_) { return fallback; }
}

function layerInfo(layer) {
    var ref = new ActionReference();
    ref.putIdentifier(C("Lyr "), layer.id);
    var desc = safeRead(function () { return executeActionGet(ref); }, null);
    function flag(key) {
        return desc && desc.hasKey(S(key)) && desc.getBoolean(S(key));
    }
    var kind = safeRead(function () { return desc.getInteger(S("layerKind")); }, 0);
    var info = {
        id:layer.id, name:layer.name, visible:layer.visible, opacity:layer.opacity,
        kind:layer.typename === "LayerSet" ? "group" :
            layer.kind === LayerKind.TEXT ? "text" : layer.kind === LayerKind.SMARTOBJECT ? "smartObject" :
            kind === 4 || (kind >= 9 && kind <= 11) ? "shape" :
            kind === 2 ? "adjustment" : layer.kind === LayerKind.NORMAL ? "pixel" : "other",
        blendMode:String(layer.blendMode).replace(/^BlendMode\./,"").toLowerCase(),
        bounds:safeRead(function () { return bounds(layer.bounds); }, null),
        grouped:!!safeRead(function () { return layer.grouped; }, flag("group")),
        hasMask:!!(flag("hasUserMask") || flag("hasVectorMask") || flag("hasFilterMask"))
    };
    if (info.kind === "text") {
        var t = layer.textItem;
        info.text = {
            contents:safeRead(function () { return t.contents.slice(0, 20000); }, ""),
            font:safeRead(function () { return t.font; }, null),
            size:safeRead(function () { return t.size.as("pt"); }, null),
            colorHex:safeRead(function () { return "#" + t.color.rgb.hexValue; }, null),
            leading:safeRead(function () { return t.useAutoLeading ? null : t.leading.as("pt"); }, null),
            tracking:safeRead(function () { return t.tracking; }, null),
            justification:safeRead(function () { return String(t.justification).split(".").pop().toLowerCase(); }, null)
        };
    }
    return info;
}

function inspectScene(doc) {
    var scene = snapshot(doc), count = 0;
    function walk(parent) {
        var list = [];
        for (var i = 0; i < parent.layers.length; i++) {
            if (count >= 200) { scene.truncated = true; break; }
            var layer = parent.layers[i], item = layerInfo(layer);
            count++;
            if (item.kind === "group") item.children = walk(layer);
            list.push(item);
        }
        return list;
    }
    scene.layers = walk(doc);
    return scene;
}

// Duplicated documents get new layer IDs. Map via the path within the layer tree.
function layerPath(doc, id, name) {
    var found;
    function walk(parent, path) {
        for (var i = 0; i < parent.layers.length; i++) {
            var layer = parent.layers[i], next = path.concat([i]);
            if (id ? layer.id === id : layer.name === name) {
                if (found) fail("PS_LAYER", "有多个同名图层，请使用图层 ID。");
                found = next;
                if (id) return;
            }
            if (layer.typename === "LayerSet") walk(layer, next);
            if (id && found) return;
        }
    }
    walk(doc, []);
    if (!found) fail("PS_LAYER", "找不到指定图层，请重新检查文档。");
    return found;
}

function atPath(parent, path) {
    for (var i = 0; i < path.length; i++) parent = parent.layers[path[i]];
    return parent;
}

function getLayer(doc, id, name) { return atPath(doc, layerPath(doc, id, name)); }

function previewImage(doc, file, layerId, hide, selection) {
    var path = layerId && layerPath(doc, layerId);
    var area = selection && selectionBounds(doc);
    if (selection && !area) fail("PS_SELECTION", "请先框选预览区域。");
    var copy;
    try {
        copy = doc.duplicate("Comfdex Preview " + new Date().getTime(), !path);
        if (path) {
            var layer = atPath(copy, path);
            if (hide) layer.visible = false;
            else {
                keepOnly(layer);
                if (layer.typename === "ArtLayer" && layer.grouped) layer.grouped = false;
            }
        }
        if (area) crop(copy, intersection(area, {width:px(copy.width),height:px(copy.height)}));
        if (selectionBounds(copy)) copy.selection.deselect();
        normalize(copy, false);
        var scale = Math.min(1, 1024 / Math.max(px(copy.width), px(copy.height)));
        if (scale < 1) copy.resizeImage(
            UnitValue(Math.max(1, Math.round(px(copy.width)*scale)), "px"),
            UnitValue(Math.max(1, Math.round(px(copy.height)*scale)), "px"),
            undefined, ResampleMethod.BICUBIC);
        png(copy, file);
        return {width:px(copy.width), height:px(copy.height)};
    } finally {
        if (copy) copy.close(SaveOptions.DONOTSAVECHANGES);
        app.activeDocument = doc;
    }
}

function agentColor(hex) {
    var color = new SolidColor();
    color.rgb.hexValue = hex.replace(/^#/,"");
    return color;
}

function rgbData(hex) {
    var d = new ActionDescriptor(), rgb = agentColor(hex).rgb;
    d.putDouble(C("Rd  "), rgb.red);
    d.putDouble(C("Grn "), rgb.green);
    d.putDouble(C("Bl  "), rgb.blue);
    return d;
}

function integers(values) {
    var list = new ActionList();
    for (var i = 0; i < values.length; i++) list.putInteger(values[i]);
    return list;
}

function adjustmentData(a) {
    var d = new ActionDescriptor(), list = new ActionList(), item = new ActionDescriptor();
    var type = S(a.kind);
    if (a.kind === "curves") {
        type = C("Crvs");
        d = curveData(a.curves);
    } else if (a.kind === "colorBalance") {
        d.putList(S("shadowLevels"), integers(a.shadows || [0,0,0]));
        d.putList(S("midtoneLevels"), integers(a.midtones || [0,0,0]));
        d.putList(S("highlightLevels"), integers(a.highlights || [0,0,0]));
        d.putBoolean(S("preserveLuminosity"), a.preserveLuminosity !== false);
    } else if (a.kind === "hueSaturation") {
        type = C("HStr");
        d.putBoolean(C("Clrz"), !!a.colorize);
        item.putInteger(C("H   "), a.hue || 0);
        item.putInteger(C("Strt"), a.saturation || 0);
        item.putInteger(C("Lght"), a.lightness || 0);
        list.putObject(C("Hst2"), item);
        d.putList(C("Adjs"), list);
    } else if (a.kind === "brightnessContrast") {
        type = S("brightnessEvent");
        d.putInteger(S("brightness"), a.brightness || 0);
        d.putInteger(S("contrast"), a.contrast || 0);
        d.putBoolean(S("useLegacy"), false);
    } else if (a.kind === "levels") {
        type = C("Lvls");
        var channel = new ActionReference();
        channel.putEnumerated(C("Chnl"), C("Chnl"), C("Cmps"));
        item.putReference(C("Chnl"), channel);
        var white = a.inputWhite === undefined ? 255 : a.inputWhite;
        if ((a.inputBlack || 0) >= white) fail("PS_LEVELS", "输入黑场必须小于白场。");
        item.putList(C("Inpt"), integers([a.inputBlack || 0, white]));
        item.putDouble(C("Gmm "), a.gamma || 1);
        item.putList(C("Otpt"), integers([a.outputBlack || 0, a.outputWhite === undefined ? 255 : a.outputWhite]));
        list.putObject(C("LvlA"), item);
        d.putList(C("Adjs"), list);
    } else if (a.kind === "vibrance") {
        d.putInteger(S("vibrance"), a.vibrance || 0);
        d.putInteger(S("saturation"), a.saturation || 0);
    } else if (a.kind === "photoFilter" || a.kind === "solidColor") {
        d.putObject(C("Clr "), C("RGBC"), rgbData(a.colorHex));
        if (a.kind === "photoFilter") {
            d.putInteger(S("density"), a.density || 25);
            d.putBoolean(S("preserveLuminosity"), a.preserveLuminosity !== false);
        } else type = S("solidColorLayer");
    } else fail("PS_ADJUST", "未知的调整层类型。");
    return {type:type, data:d};
}

function appearance(layer, a) {
    if (a.visible !== undefined) layer.visible = a.visible;
    if (a.opacity !== undefined) layer.opacity = a.opacity;
    if (a.blendMode) {
        var key = a.blendMode.toUpperCase().replace(/[\s_-]/g, "");
        if (key === "COLOR") key = "COLORBLEND";
        if (!BlendMode[key]) fail("PS_BLEND", "不支持该混合模式。");
        layer.blendMode = BlendMode[key];
    }
    if (a.clipToLayer !== undefined && layer.grouped !== a.clipToLayer) layer.grouped = a.clipToLayer;
}

function addAdjustment(doc, a) {
    var target = a.targetLayerId ? getLayer(doc, a.targetLayerId) : doc.activeLayer;
    doc.activeLayer = target;
    var cls = a.kind === "solidColor" ? S("contentLayer") : C("AdjL");
    var value = adjustmentData(a), make = new ActionDescriptor();
    var ref = new ActionReference(), layer = new ActionDescriptor();
    ref.putClass(cls);
    make.putReference(C("null"), ref);
    layer.putString(C("Nm  "), a.name || "Comfdex · " + a.kind);
    layer.putObject(C("Type"), value.type, value.data);
    make.putObject(C("Usng"), cls, layer);
    executeAction(C("Mk  "), make, DialogModes.NO);
    var created = doc.activeLayer;
    if (created.id === target.id) fail("PS_ADJUST", "未能创建调整图层。");
    if (a.kind !== "solidColor") {
        var set = new ActionDescriptor(), current = new ActionReference();
        current.putEnumerated(C("AdjL"), C("Ordn"), C("Trgt"));
        set.putReference(C("null"), current);
        set.putObject(C("T   "), value.type, value.data);
        executeAction(C("setd"), set, DialogModes.NO);
    }
    if (created.parent.id !== target.parent.id || target.typename === "LayerSet")
        created.move(target, ElementPlacement.PLACEBEFORE);
    appearance(created, a);
    return {layerId:created.id, name:created.name};
}

function matchLayers(doc, config) {
    var ids = [], target = config.targetLayerId;
    for (var i = 0; i < config.adjustments.length; i++) {
        var plan = config.adjustments[i];
        var result = addAdjustment(doc, {
            kind:plan.kind === "balance" ? "colorBalance" : plan.kind === "brightness" ? "brightnessContrast" : "curves",
            curves:plan.adjustments, midtones:plan.levels, brightness:plan.brightness, contrast:plan.contrast,
            name:"Comfdex · 追色 · " + plan.name, targetLayerId:target, opacity:plan.opacity,
            blendMode:plan.blend === "color" ? "color" : "luminosity", clipToLayer:true
        });
        ids.push(result.layerId);
        target = result.layerId;
    }
    return {targetLayerId:config.targetLayerId, layerIds:ids};
}

function editText(doc, a) {
    var layer;
    if (a.create) {
        layer = doc.artLayers.add();
        layer.kind = LayerKind.TEXT;
        if (a.layerName) layer.name = a.layerName;
    } else {
        layer = getLayer(doc, a.layerId, a.layerName);
        if (layer.typename !== "ArtLayer" || layer.kind !== LayerKind.TEXT)
            fail("PS_TEXT", "目标不是可编辑的文字图层。");
    }
    doc.activeLayer = layer;
    var t = layer.textItem;
    if (a.contents !== undefined) t.contents = a.contents.replace(/\r?\n/g, "\r");
    if (a.font) t.font = a.font;
    if (a.size !== undefined) t.size = UnitValue(a.size,"pt");
    if (a.colorHex) t.color = agentColor(a.colorHex);
    if (a.leading !== undefined) { t.useAutoLeading = false; t.leading = UnitValue(a.leading,"pt"); }
    if (a.tracking !== undefined) t.tracking = a.tracking;
    if (a.justification) t.justification = Justification[a.justification.toUpperCase()];
    if (a.x !== undefined || a.y !== undefined) {
        var pos = t.position;
        t.position = [a.x === undefined ? pos[0] : UnitValue(a.x,"px"),
            a.y === undefined ? pos[1] : UnitValue(a.y,"px")];
    }
    return {layerId:layer.id, name:layer.name, text:layerInfo(layer).text};
}

function manageLayer(doc, a) {
    var op = a.action, layer = op === "createGroup" ? doc.layerSets.add() : getLayer(doc,a.layerId,a.layerName);
    var id = layer.id;
    doc.activeLayer = layer;
    if (op === "delete") { layer.remove(); return {deleted:true,layerId:id}; }
    if (op === "duplicate") layer = layer.duplicate();
    doc.activeLayer = layer;
    if (a.name !== undefined) layer.name = a.name;
    if (op === "translate") layer.translate(a.dx,a.dy);
    if (op === "scale") layer.resize(a.percentX,a.percentY,AnchorPosition.MIDDLECENTER);
    if (op === "moveTo" || op === "align") {
        var b = bounds(layer.bounds), x = a.x, y = a.y;
        if (op === "align") {
            var r = a.referenceLayerId ? bounds(getLayer(doc,a.referenceLayerId).bounds) :
                {x:0,y:0,width:px(doc.width),height:px(doc.height)};
            x = b.x; y = b.y;
            if (a.align === "left") x = r.x;
            if (a.align === "right") x = r.x + r.width - b.width;
            if (a.align === "centerX") x = r.x + (r.width-b.width)/2;
            if (a.align === "top") y = r.y;
            if (a.align === "bottom") y = r.y + r.height - b.height;
            if (a.align === "centerY") y = r.y + (r.height-b.height)/2;
        }
        layer.translate(x-b.x,y-b.y);
    }
    if (op === "reorder") {
        var siblings = layer.parent.layers;
        var target = a.reorder === "front" ? siblings[0] :
            a.reorder === "back" ? siblings[siblings.length-1] : getLayer(doc,a.targetLayerId);
        var before = a.reorder === "front" || a.reorder === "above" ||
            (a.reorder === "back" && target.isBackgroundLayer);
        if (target.id !== layer.id) layer.move(target, before ? ElementPlacement.PLACEBEFORE : ElementPlacement.PLACEAFTER);
    }
    appearance(layer,a);
    return {layerId:layer.id, name:layer.name, action:op};
}

var agentTask;
function agentInHistory() {
    var config = agentTask.config, doc = agentTask.doc;
    try {
        if (config.action === "add_adjustment_layer") agentTask.result = addAdjustment(doc, config.args);
        else if (config.action === "match_color") agentTask.result = matchLayers(doc, config);
        else if (config.action === "edit_text_layer") agentTask.result = editText(doc, config.args);
        else if (config.action === "manage_layer") agentTask.result = manageLayer(doc, config.args);
    } catch (error) { agentTask.error = error; }
}

function agentDispatch(config) {
    var a = config.args;
    if (config.action === "snapshot_create" || config.action === "snapshot_restore") return agentSnapshot(config);
    if (!app.documents.length) fail("PS_DOCUMENT","请先打开 Photoshop 文档。");
    var doc = app.activeDocument;
    if (config.documentId !== undefined && activeId("document") !== config.documentId)
        fail("PS_DOCUMENT_CHANGED", "活动文档已切换，请回到本轮原文档。");
    if (config.action === "scene_inspect") return inspectScene(doc);
    if (config.action === "capture_preview") {
        var preview = previewImage(doc, config.image, a.layerId, false, a.selection);
        preview.documentId = activeId("document");
        return preview;
    }
    if (config.action === "match_samples") {
        var source = snapshot(doc), id = a.targetLayerId || source.layerIds[0];
        if (id === a.referenceLayerId) fail("PS_LAYER", "目标层和参考层不能相同。");
        previewImage(doc, config.image, id, false, false);
        previewImage(doc, config.reference, a.referenceLayerId || id, !a.referenceLayerId, false);
        return {document:source, targetLayerId:id};
    }
    var before = doc.activeHistoryState;
    agentTask = {doc:doc, config:config};
    try {
        doc.suspendHistory("Comfdex · AI Agent", "agentInHistory()");
        if (agentTask.error) throw agentTask.error;
        if (!agentTask.result) fail("PS_AGENT", "未能执行 Photoshop 操作。");
        return agentTask.result;
    } catch (error) {
        try { doc.activeHistoryState = before; }
        catch (_) { fail("PS_ROLLBACK", "本次操作未能撤销，请检查图层或回退到本轮基线。"); }
        throw error;
    } finally { agentTask = null; }
}

function dispatch(config) {
    if (config.args) return agentDispatch(config);
    if (config.action === "inspect")
        return { version: app.version, document: app.documents.length ? snapshot(app.activeDocument) : null };
    if (config.action === "capture") return capture(config);
    if (config.action === "write") return write(config);
    if (config.action === "open") { app.open(new File(config.image)); return true; }
    if (config.action === "decode") {
        var previous = app.documents.length ? app.activeDocument : null;
        var input;
        try {
            input = app.open(new File(config.image));
            normalize(input, true);
            png(input, config.output);
            return true;
        } finally {
            if (input) input.close(SaveOptions.DONOTSAVECHANGES);
            if (previous) app.activeDocument = previous;
        }
    }
    fail("PS_BRIDGE", "未知的 Photoshop 操作。");
}

var dialogs = app.displayDialogs;
var rulers = app.preferences.rulerUnits;
var result;
try {
    app.displayDialogs = DialogModes.NO;
    app.preferences.rulerUnits = Units.PIXELS;
    result = { value: dispatch(comfdex) };
} catch (error) {
    result = { error: { code: error.code || "PS_BRIDGE", message: String(error.message || error) } };
} finally {
    app.displayDialogs = dialogs;
    app.preferences.rulerUnits = rulers;
}
var reply = new File(comfdex.reply);
reply.encoding = "UTF-8";
if (reply.open("w")) { reply.write(stringify(result)); reply.close(); }
