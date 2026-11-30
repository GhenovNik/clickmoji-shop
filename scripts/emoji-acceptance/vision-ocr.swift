// Local OCR with Apple Vision (no network, no install). Usage: swift vision-ocr.swift <png> [<png> ...]
// Prints one JSON array to stdout: [{"file": "<path>", "texts": ["..."]}, ...]. Any failure exits 1
// with a message on stderr; the caller treats that as a rejection (fail closed).
import Foundation
import ImageIO
import Vision

struct PictureText: Codable {
    let file: String
    let texts: [String]
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(1)
}

let files = Array(CommandLine.arguments.dropFirst())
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
    request.recognitionLanguages = ["ru-RU", "en-US"]
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    do {
        try handler.perform([request])
    } catch {
        fail("OCR failed for \(path): \(error.localizedDescription)")
    }
    var texts: [String] = []
    for observation in request.results ?? [] {
        if let candidate = observation.topCandidates(1).first {
            texts.append(candidate.string)
        }
    }
    results.append(PictureText(file: path, texts: texts))
}

do {
    let data = try JSONEncoder().encode(results)
    FileHandle.standardOutput.write(data)
} catch {
    fail("cannot encode OCR result: \(error.localizedDescription)")
}
