// Assistant-domain routing (TS parity: src/core/assistantRouting.ts).
use std::sync::OnceLock;

use rune::Module;

static DOMAIN_NO_EDIT: OnceLock<regex::Regex> = OnceLock::new();
static DOMAIN_NO_EXECUTE: OnceLock<regex::Regex> = OnceLock::new();
static DOMAIN_ENGINEERING: OnceLock<regex::Regex> = OnceLock::new();
static DOMAIN_WRITING: OnceLock<regex::Regex> = OnceLock::new();
static DOMAIN_CREATIVE: OnceLock<regex::Regex> = OnceLock::new();
static DOMAIN_PRODUCTIVITY: OnceLock<regex::Regex> = OnceLock::new();
static DOMAIN_RESEARCH: OnceLock<regex::Regex> = OnceLock::new();
static DOMAIN_EXPLAIN: OnceLock<regex::Regex> = OnceLock::new();
static DOMAIN_USER_ACTION: OnceLock<regex::Regex> = OnceLock::new();
static DOMAIN_CREATIVE_PREFIX: OnceLock<regex::Regex> = OnceLock::new();

fn domain_re(cell: &'static OnceLock<regex::Regex>, pattern: &str) -> &'static regex::Regex {
    cell.get_or_init(|| regex::Regex::new(pattern).expect("domain regex"))
}

/// TS parity: inferAssistantDomain in `src/core/assistantRouting.ts`.
/// Returns "" for the TS `null` route (engineering or ambiguous input).
/// NFKC normalization is approximated with trim + lowercase; the patterns
/// only rely on ASCII word boundaries.
#[rune::function(keep)]
fn sa_infer_assistant_domain(text: &str) -> String {
    let t = text.trim().to_lowercase();
    if t.is_empty() {
        return "conversation".to_string();
    }
    let no_edit = domain_re(
        &DOMAIN_NO_EDIT,
        r"\b(?:jangan|tidak|tanpa|without|do not|don't|no|hanya|cuma|only)\b.{0,45}\b(?:edit|ubah|modifikasi|fix|perbaiki|implement(?:asi)?|execute|jalankan|kode|code|menulis kode)\b",
    );
    let no_execute = domain_re(
        &DOMAIN_NO_EXECUTE,
        r"\b(?:jangan|tidak|tanpa|without|do not|don't|only|hanya|cuma)\b.{0,45}\b(?:run|jalankan|execute|implement|perbaiki|fix|ubah|edit|deploy|commit|push)\b",
    );
    if no_edit.is_match(&t) || no_execute.is_match(&t) {
        return "research".to_string();
    }
    let engineering = domain_re(
        &DOMAIN_ENGINEERING,
        r"\b(?:source\s*code|codebase|commit|branch|bug|error|stack\s*trace|repo|repository|git|npm|bun\s+(?:run|test|install)|docker|typescript|node\.js|api\s*endpoint|database|schema|migration|refactor|unit\s*test|src\/|\.tsx?\b|\.py\b|\.rdy\b|javascript|implementasi\s+fitur)\b",
    );
    if engineering.is_match(&t) {
        return String::new();
    }
    let productivity = domain_re(
        &DOMAIN_PRODUCTIVITY,
        r"\b(?:remind|reminder|ingatkan|pengingat|jadwalkan|schedule|agenda|kalender|calendar|meeting|appointment|pengaturan\s+waktu|to-do|todo|tugas\s+besok)\b",
    );
    if productivity.is_match(&t) {
        return "productivity".to_string();
    }
    let creative = domain_re(
        &DOMAIN_CREATIVE,
        r"\b(?:poster|gambar|image|illustration|ilustrasi|visual|desain\s+(?:logo|banner|poster)|logo|banner|animasi|motion|video|musik|music|render|foto|photograph)\b",
    );
    let user_action = domain_re(
        &DOMAIN_USER_ACTION,
        r"\b(?:buatkan|buat|bikin|create|generate|make|kirim|send|upload|unggah|posting|publish|daftarkan|booking|pesankan|isi\s+form|set\s+reminder)\b",
    );
    let creative_prefix = domain_re(&DOMAIN_CREATIVE_PREFIX, r"^(?:desain|design|render)\b");
    if creative.is_match(&t) && (user_action.is_match(&t) || creative_prefix.is_match(&t)) {
        return "creative".to_string();
    }
    let writing = domain_re(
        &DOMAIN_WRITING,
        r"\b(?:caption|surat|email|pesan|memo|artikel|berita|proposal|copywriting|blog|puisi|cerpen|cerita|narasi|script\s+video|ringkas|rangkuman|summary|summarize|rewrite|parafrase|paraphrase|undangan|presentasi|essay|pidato|draft|menulis|tuliskan|buatkan\s+teks|write\s+(?:a|an|the)|social\s+post)\b",
    );
    if writing.is_match(&t) {
        return "writing".to_string();
    }
    let research = domain_re(
        &DOMAIN_RESEARCH,
        r"\b(?:riset|research|cari|carikan|temukan|find|search|bandingkan|compare|perbandingan|harga\s+terbaru|terbaru|latest|berita\s+terkini|literatur|sumber|referensi|travel|wisata|perjalanan|restoran|hotel|rekomendasi|recommend)\b",
    );
    if research.is_match(&t) {
        return "research".to_string();
    }
    let explain = domain_re(
        &DOMAIN_EXPLAIN,
        r"^(?:tolong\s+)?(?:jelaskan|apa\s+itu|apa\s+yang|mengapa|kenapa|bagaimana|gimana|what\s+is|how\s+does|why\s+is|explain|describe)\b",
    );
    if explain.is_match(&t) {
        return "knowledge".to_string();
    }
    String::new()
}

pub(crate) fn register(m: &mut Module) -> Result<(), rune::ContextError> {
    m.function_meta(sa_infer_assistant_domain__meta)?;
    Ok(())
}
