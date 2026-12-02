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

function dispatch(config) {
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
