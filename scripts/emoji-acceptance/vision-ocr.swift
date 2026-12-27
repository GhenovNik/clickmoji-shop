// Local OCR with Apple Vision (no network, no install). Usage: swift vision-ocr.swift <png> [<png> ...]
// Prints one JSON array to stdout: [{"file": "<path>", "texts": ["..."]}, ...]. Any failure exits 1
// with a message on stderr; the caller treats that as a rejection (fail closed).
import Foundation
import ImageIO
import Vision

struct PictureText: Codable {
    let file: String
    let texts: [String]
    let boxes: [[CGFloat]]?
    let faces: Int?
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(1)
}

// Only the ES comparison asks for the layout. Preserve the original request and JSON otherwise.
var files = Array(CommandLine.arguments.dropFirst())
let layout = files.first == "--es" || files.first == "--en-layout"
let spanish = files.first == "--es"
if layout { files.removeFirst() }
if files.isEmpty {
    fail("usage: vision-ocr.swift <png> [<png> ...]")
}

var results: [PictureText] = []
for path in files {
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil),
          let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
        fail("cannot read image: \(path)")
    }
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = false
    request.recognitionLanguages = spanish ? ["es-ES"] : ["ru-RU", "en-US"]
    let faces = VNDetectFaceRectanglesRequest()
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    do {
        try handler.perform(layout ? [request, faces] : [request])
    } catch {
        fail("OCR failed for \(path): \(error.localizedDescription)")
    }
    var texts: [String] = []
    var boxes: [[CGFloat]] = []
    for observation in request.results ?? [] {
        if let candidate = observation.topCandidates(1).first {
            texts.append(candidate.string)
            let box = observation.boundingBox
            boxes.append([box.minX, 1 - box.maxY, box.maxX, 1 - box.minY])
        }
    }
    results.append(PictureText(file: path, texts: texts, boxes: layout ? boxes : nil,
                               faces: layout ? faces.results?.count : nil))
}

do {
    let data = try JSONEncoder().encode(results)
    FileHandle.standardOutput.write(data)
} catch {
    fail("cannot encode OCR result: \(error.localizedDescription)")
}
