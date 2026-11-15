"""Local lattice repair and boundary-only exposure matching."""
import cv2
import numpy as np


def repair_grid(rgb):
    height, width = rgb.shape[:2]
    if min(height, width) < 16:
        return rgb.copy()
    image = np.pad(rgb, ((0, height % 2), (0, width % 2), (0, 0)), mode='edge')
    kernel = np.array([1, -8, 28, -56, 70, -56, 28, -8, 1], np.float32) / 256
    horizontal = cv2.sepFilter2D(image, -1, kernel, np.ones(1, np.float32))
    vertical = cv2.sepFilter2D(image, -1, np.ones(1, np.float32), kernel)
    lattice = horizontal + vertical - cv2.sepFilter2D(horizontal, -1, np.ones(1, np.float32), kernel)
    gray = cv2.GaussianBlur(cv2.cvtColor(image, cv2.COLOR_RGB2GRAY), (0, 0), .8)
    gradient = cv2.magnitude(cv2.Sobel(gray, cv2.CV_32F, 1, 0), cv2.Sobel(gray, cv2.CV_32F, 0, 1))
    valid = 1 - cv2.dilate((gradient > .12).astype(np.float32), np.ones((9, 9), np.uint8))
    fields = []
    for y, x in ((0, 0), (0, 1), (1, 0), (1, 1)):
        weights = valid[y::2, x::2]
        denominator = cv2.GaussianBlur(weights, (0, 0), 8)
        numerator = cv2.GaussianBlur(lattice[y::2, x::2] * weights[:, :, None], (0, 0), 8)
        fields.append(numerator / np.maximum(denominator[:, :, None], 1e-5))
    fields = np.stack(fields)
    fields -= fields.mean(axis=0, keepdims=True)
    amplitude = fields.max(axis=0) - fields.min(axis=0)
    confidence = np.clip((amplitude - .2/255) / (.65/255), 0, 1)
    confidence *= np.minimum.reduce([valid[y::2, x::2] for y, x in ((0, 0), (0, 1), (1, 0), (1, 1))])[:, :, None]
    fields = np.clip(fields * confidence, -.055, .055)
    fields -= fields.mean(axis=0, keepdims=True)
    output = image.copy()
    for index, (y, x) in enumerate(((0, 0), (0, 1), (1, 0), (1, 1))):
        output[y::2, x::2] -= fields[index]
    residual_kernel = np.array([-1, 2, -1], np.float32) / 4
    horizontal = cv2.sepFilter2D(output, -1, residual_kernel, np.ones(1, np.float32))
    vertical = cv2.sepFilter2D(output, -1, np.ones(1, np.float32), residual_kernel)
    residual = horizontal + vertical - cv2.sepFilter2D(horizontal, -1, np.ones(1, np.float32), residual_kernel)
    output -= np.clip(residual, -.025, .025) * (.45 * valid[:, :, None])
    return output[:height, :width].clip(0, 1).astype(np.float32)


def match_seam(generated, reference, mask, strength=.35):
    if strength <= 0:
        return generated.copy()
    unknown = (mask > 0).astype(np.uint8)
    known = 1 - unknown
    if known.sum() < 64 or not unknown.any():
        return generated.copy()
    source = np.where(generated <= .04045, generated/12.92, ((generated+.055)/1.055)**2.4)
    target = np.where(reference <= .04045, reference/12.92, ((reference+.055)/1.055)**2.4)
    # Exposure ratios preserve black levels and avoid fitting contrast or chroma spread.
    ratio = np.log(np.maximum(target, .005)) - np.log(np.maximum(source, .005))
    denominator = cv2.GaussianBlur(known.astype(np.float32), (0, 0), 8)
    bias = cv2.GaussianBlur(ratio * known[:, :, None], (0, 0), 8)
    bias /= np.maximum(denominator[:, :, None], 1e-5)
    distance, labels = cv2.distanceTransformWithLabels(unknown, cv2.DIST_L2, 5,
                                                    labelType=cv2.DIST_LABEL_PIXEL)
    field = bias[known > 0][np.maximum(labels-1, 0)].clip(-.25, .25)
    fade = np.square(np.maximum(0, 1-distance/96)) * unknown
    corrected = source * np.exp(field * fade[:, :, None] * min(1, strength))
    corrected = np.where(corrected <= .0031308, corrected*12.92,
                         1.055*np.maximum(corrected, 0)**(1/2.4)-.055)
    result = generated.copy()
    active = (unknown > 0) & (distance < 96)
    result[active] = corrected[active].clip(0, 1)
    return result.astype(np.float32)
