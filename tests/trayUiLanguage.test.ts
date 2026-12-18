import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

/**
 * Guardrail for the repository language rule: SuperAgent Tray text is English only.
 *
 * The Tray dashboard and its native shell must not regress to Indonesian copy.
 * Scanning is intentionally lexical (word boundaries) and includes comments,
 * because documentation and comments follow the same rule.
 */

const TRAY_ROOT = path.resolve(process.cwd(), "apps", "superagent-tray");
const EXTENSIONS = new Set([".js", ".html", ".css", ".rs", ".md", ".json", ".nsh"]);
const SKIP_SEGMENTS = new Set(["node_modules", "target", "dist", "standalone", ".git"]);

/**
 * Unambiguous Indonesian markers. Words that collide with English or code
 * syntax (e.g. "ini" inside ".ini" files) are guarded with explicit boundaries.
 */
const INDONESIAN = [
  "dan", "yang", "untuk", "dengan", "tidak", "belum", "sudah", "bisa", "akan",
  "dari", "pada", "ini", "itu", "atau", "juga", "masih", "harus", "jika", "karena", "saat",
  "agar", "oleh", "dalam", "lebih", "hanya", "saja", "semua", "setiap",
  "tersebut", "adalah", "telah", "sedang", "perlu", "anda", "kami", "kita",
  "saya", "mereka", "dibuat", "dapat", "menjadi", "secara", "sesuai", "tanpa",
  "antara", "terhadap", "sebagai", "namun", "tetapi", "serta", "bagi", "kepada",
  "apakah", "bagaimana", "mengapa",
  "akses", "pengaturan", "berkas", "perangkat", "simpan", "batal", "izin",
  "proyek", "antrean", "menunggu", "disetujui", "ditolak", "berhasil", "gagal",
  "memuat", "tersedia", "nonaktif", "riwayat", "catatan", "sandi", "pratinjau",
  "unggah", "unduh", "salin", "segarkan", "aturan", "permintaan", "tinjau",
  "cabut", "bersihkan", "tunduk", "tolak", "kelola", "berikan", "pusat",
  "koneksi", "jaringan", "keamanan", "wajib", "ketik", "centang", "pilih",
  "mulai", "tutup", "hapus", "ubah", "cari", "kunci", "peran", "sesi", "pesan",
] as const;

const ALLOW_MARKER = "allow-indonesian-copy";

function languagePattern(): RegExp {
  const alternatives = INDONESIAN.map((word) => {
    // ".ini" and similar file extensions are not the Indonesian word "ini".
    if (word === "ini" || word === "itu") return `(?<![\\w.])${word}(?![\\w])`;
    return word;
  });
  return new RegExp(`(?<![\\w])(${alternatives.join("|")})(?![\\w])`, "i");
}

function walk(dir: string, out: string[]): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_SEGMENTS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), out);
      continue;
    }
    if (EXTENSIONS.has(path.extname(entry.name).toLowerCase())) out.push(path.join(dir, entry.name));
  }
  return out;
}

describe("SuperAgent Tray copy stays English", () => {
  it("contains no Indonesian user-facing text, comments, or documentation", () => {
    const pattern = languagePattern();
    const files = walk(TRAY_ROOT, []);
    const violations: string[] = [];

    for (const file of files) {
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      lines.forEach((line, index) => {
        if (line.toLowerCase().includes(ALLOW_MARKER)) return;
        const match = pattern.exec(line);
        if (!match) return;
        const relative = path.relative(process.cwd(), file).replaceAll("\\", "/");
        violations.push(`${relative}:${index + 1}: [${match[1]}] ${line.trim().slice(0, 140)}`);
      });
    }

    expect(
      violations,
      `Indonesian copy found in SuperAgent Tray (${violations.length} lines):\n${violations.slice(0, 40).join("\n")}`,
    ).toEqual([]);
  });
});
