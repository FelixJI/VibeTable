// Native UI Automation COM reader for the single-HWND S42 Shell document
// observation. Built by the repository w64devkit g++ against
// <uiautomationclient.h> with WRL ComPtr (no hand-written COM vtable), so no
// CLR/WPF assembly set or managed client-side provider registration sits
// between process entry and IUIAutomation::ElementFromHandle. The caller's 5s
// budget covers the whole process: no prewarm, no retry.
//
// Contract: one exact positive HWND; the unique Document/Edit (an Edit under a
// StatusBar is excluded) is read through TextPattern (4096 chars) or
// ValuePattern (over 4096 fails); at most one TabItem. Success writes exactly
// one UTF-8 Base64 frame "VIBETABLE_UIA1\t<name>\t<text>" (<= 65536) to
// stdout; any failure writes no document. stderr carries only UIA_STAGE /
// UIA_OBSERVER_ERROR lines with fixed names, elapsedMs and bounded counts.
#include <windows.h>
#include <ole2.h>
#include <wrl/client.h>

#define INITGUID
#include <uiautomationclient.h>

#include <charconv>
#include <cstdint>
#include <cstdio>
#include <stdexcept>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>

namespace {

using Microsoft::WRL::ComPtr;

constexpr char kHeader[] = "VIBETABLE_UIA1\t";
constexpr size_t kTextLimit = 4096;  // characters, like the managed GetText(4096)
constexpr size_t kFrameLimit = 65536;
const ULONGLONG kStarted = GetTickCount64();

struct Failure {
    const char *code;
    std::string detail;
};

[[noreturn]] void Fail(const char *code, std::string detail = {}) {
    throw Failure{code, std::move(detail)};
}

std::string Hex(HRESULT hr) {
    char text[16];
    std::snprintf(text, sizeof text, "%08lX", static_cast<unsigned long>(hr));
    return text;
}

void Stage(const char *name, const std::string &detail = {}) {
    std::fprintf(stderr, "UIA_STAGE %s elapsedMs=%llu%s%s\n", name, GetTickCount64() - kStarted,
                 detail.empty() ? "" : " ", detail.c_str());
}

// Fail closed on a failing HRESULT; a SUCCEEDED call that yields no object fails too.
void Check(HRESULT hr, const char *stage) {
    if (FAILED(hr)) Fail("UIA_COM_FAILURE", std::string(stage) + " hresult=0x" + Hex(hr));
}

template <typename T>
T *Check(HRESULT hr, ComPtr<T> &value, const char *stage) {
    Check(hr, stage);
    if (!value) Fail("UIA_COM_FAILURE", std::string(stage) + " returned no object");
    return value.Get();
}

// Owns one out-parameter BSTR; Put() frees any previous string before reuse.
class Bstr {
public:
    Bstr() = default;
    Bstr(const Bstr &) = delete;
    Bstr &operator=(const Bstr &) = delete;
    ~Bstr() { SysFreeString(value_); }
    BSTR *Put() {
        SysFreeString(std::exchange(value_, nullptr));
        return &value_;
    }
    std::wstring_view Get() const {
        return value_ ? std::wstring_view(value_, SysStringLen(value_)) : std::wstring_view();
    }

private:
    BSTR value_ = nullptr;
};

class Apartment {  // MTA, like the managed observer's [MTAThread]
public:
    Apartment() : hr(CoInitializeEx(nullptr, COINIT_MULTITHREADED)) {}
    ~Apartment() {
        if (SUCCEEDED(hr)) CoUninitialize();
    }

    const HRESULT hr;
};

std::string Utf8(std::wstring_view text) {
    if (text.empty()) return {};
    const int length = static_cast<int>(text.size());
    const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(), length, nullptr, 0,
                                         nullptr, nullptr);
    if (size <= 0) Fail("UIA_UTF8");
    std::string out(static_cast<size_t>(size), '\0');
    if (WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, text.data(), length, out.data(), size, nullptr,
                            nullptr) != size)
        Fail("UIA_UTF8");
    return out;
}

std::string Base64(const std::string &bytes) {
    if (bytes.empty()) return {};
    const auto *data = reinterpret_cast<const BYTE *>(bytes.data());
    const auto size = static_cast<DWORD>(bytes.size());
    const DWORD flags = CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF;
    DWORD length = 0;
    if (!CryptBinaryToStringA(data, size, flags, nullptr, &length) || length == 0) Fail("UIA_FRAME");
    std::string out(length, '\0');  // includes the terminator slot
    if (!CryptBinaryToStringA(data, size, flags, out.data(), &length)) Fail("UIA_FRAME");
    out.pop_back();  // drop the terminator
    return out;
}

constexpr size_t EncodedLength(size_t bytes) { return (bytes + 2) / 3 * 4; }

// SUCCEEDED alone is not enough: a pattern may be reported with no object.
template <typename T>
bool TryPattern(IUIAutomationElement *element, PATTERNID id, REFIID iid, ComPtr<T> &pattern) {
    const HRESULT hr = element->GetCurrentPatternAs(id, iid, reinterpret_cast<void **>(pattern.GetAddressOf()));
    return SUCCEEDED(hr) && pattern;
}

bool IsStatusBarEdit(IUIAutomationElement *element, IUIAutomationTreeWalker *walker) {
    CONTROLTYPEID type = 0;
    Check(element->get_CurrentControlType(&type), "document-type");
    if (type != UIA_EditControlTypeId) return false;
    ComPtr<IUIAutomationElement> parent;
    Check(walker->GetParentElement(element, parent.GetAddressOf()), "document-parent");
    if (!parent) return false;
    CONTROLTYPEID parentType = 0;
    Check(parent->get_CurrentControlType(&parentType), "document-parent-type");
    return parentType == UIA_StatusBarControlTypeId;
}

std::string ReadDocument(HWND hwnd) {
    Stage("com-init begin");
    Apartment apartment;
    Check(apartment.hr, "com-init");
    Stage("com-init end");
    ComPtr<IUIAutomation> automation;
    Stage("factory begin");
    Check(CoCreateInstance(CLSID_CUIAutomation, nullptr, CLSCTX_INPROC_SERVER, IID_IUIAutomation,
                           reinterpret_cast<void **>(automation.GetAddressOf())),
          automation, "factory");
    Stage("factory end");
    Stage("root begin");
    ComPtr<IUIAutomationElement> root;
    Check(automation->ElementFromHandle(hwnd, root.GetAddressOf()), root, "root");
    Stage("root end");

    auto condition = [&](CONTROLTYPEID type) {
        VARIANT value;
        VariantInit(&value);
        value.vt = VT_I4;
        value.lVal = type;
        ComPtr<IUIAutomationCondition> result;
        Check(automation->CreatePropertyCondition(UIA_ControlTypePropertyId, value, result.GetAddressOf()),
              result, "condition");
        return result;
    };
    ComPtr<IUIAutomationCondition> documents;
    Check(automation->CreateOrCondition(condition(UIA_DocumentControlTypeId).Get(),
                                        condition(UIA_EditControlTypeId).Get(), documents.GetAddressOf()),
          documents, "document-condition");
    ComPtr<IUIAutomationTreeWalker> walker;
    Check(automation->get_RawViewWalker(walker.GetAddressOf()), walker, "raw-view-walker");

    Stage("document-query begin");
    ComPtr<IUIAutomationElement> sole;
    int count = 0;
    while (count == 0) {
        ComPtr<IUIAutomationElementArray> found;
        Check(root->FindAll(TreeScope_Descendants, documents.Get(), found.GetAddressOf()), found, "document-query");
        int length = 0;
        Check(found->get_Length(&length), "document-length");
        for (int index = 0; index < length; ++index) {
            ComPtr<IUIAutomationElement> element;
            Check(found->GetElement(index, element.GetAddressOf()), element, "document-element");
            if (IsStatusBarEdit(element.Get(), walker.Get())) continue;
            if (!sole) sole = element;
            ++count;
        }
        if (count == 0) Sleep(25);
    }
    Stage("document-query end", "count=" + std::to_string(count));
    if (count != 1) Fail("UIA_DOCUMENT_COUNT", "expected=1 actual=" + std::to_string(count));

    ComPtr<IUIAutomationElementArray> tabs;
    Stage("tab-query begin");
    Check(root->FindAll(TreeScope_Descendants, condition(UIA_TabItemControlTypeId).Get(), tabs.GetAddressOf()),
          tabs, "tab-query");
    int tabCount = 0;
    Check(tabs->get_Length(&tabCount), "tab-length");
    Stage("tab-query end", "count=" + std::to_string(tabCount));
    if (tabCount > 1) Fail("UIA_TAB_COUNT", "maximum=1 actual=" + std::to_string(tabCount));

    Stage("pattern begin");
    ComPtr<IUIAutomationTextPattern> textPattern;
    ComPtr<IUIAutomationValuePattern> valuePattern;
    const bool hasText = TryPattern(sole.Get(), UIA_TextPatternId, IID_IUIAutomationTextPattern, textPattern);
    const bool hasValue =
        !hasText && TryPattern(sole.Get(), UIA_ValuePatternId, IID_IUIAutomationValuePattern, valuePattern);
    if (!hasText && !hasValue) Fail("UIA_TEXT_PATTERN");
    Stage("pattern end", hasText ? "kind=text" : "kind=value");
    Stage("read-text begin");
    Bstr text;
    if (hasText) {
        ComPtr<IUIAutomationTextRange> range;
        Check(textPattern->get_DocumentRange(range.GetAddressOf()), range, "read-text");
        Check(range->GetText(static_cast<int>(kTextLimit), text.Put()), "read-text");
    } else {
        Check(valuePattern->get_CurrentValue(text.Put()), "read-text");
    }
    if (text.Get().size() > kTextLimit) Fail("UIA_TEXT_LIMIT");
    Bstr name;
    Check(sole->get_CurrentName(name.Put()), "read-name");
    Stage("read-text end");

    Stage("encode begin");
    if (name.Get().size() > kFrameLimit) Fail("UIA_FRAME_LIMIT");
    const std::string nameBytes = Utf8(name.Get());
    const std::string textBytes = Utf8(text.Get());
    const size_t frameLength =
        sizeof(kHeader) - 1 + EncodedLength(nameBytes.size()) + 1 + EncodedLength(textBytes.size());
    if (frameLength > kFrameLimit) Fail("UIA_FRAME_LIMIT");  // bounded before encoding
    const std::string frame = kHeader + Base64(nameBytes) + '\t' + Base64(textBytes);
    Stage("encode end", "length=" + std::to_string(frame.size()));
    return frame;
}

}  // namespace

int main(int argc, char **argv) {
    std::fprintf(stderr, "UIA_STAGE native entered\n");
    SYSTEMTIME utc;
    GetSystemTime(&utc);
    std::fprintf(stderr, "UIA_STAGE observer begin elapsedMs=0 apartment=MTA utc=%04u-%02u-%02uT%02u:%02u:%02u.%03uZ\n",
                 utc.wYear, utc.wMonth, utc.wDay, utc.wHour, utc.wMinute, utc.wSecond, utc.wMilliseconds);
    try {
        if (argc != 2) Fail("UIA_ARGUMENT_INVALID");
        const std::string_view argument = argv[1];
        uintptr_t hwnd = 0;
        const auto parsed = std::from_chars(argument.data(), argument.data() + argument.size(), hwnd);
        if (argument.empty() || parsed.ec != std::errc()
            || parsed.ptr != argument.data() + argument.size() || hwnd == 0)
            Fail("UIA_ARGUMENT_INVALID");
        const std::string frame = ReadDocument(reinterpret_cast<HWND>(hwnd));
        if (std::fwrite(frame.data(), 1, frame.size(), stdout) != frame.size() || std::fflush(stdout) != 0)
            Fail("UIA_FRAME");
        Stage("output end");
        return 0;
    } catch (const Failure &failure) {
        std::fprintf(stderr, "UIA_OBSERVER_ERROR %s%s%s\n", failure.code, failure.detail.empty() ? "" : " ",
                     failure.detail.c_str());
        return 1;
    } catch (const std::exception &) {
        std::fprintf(stderr, "UIA_OBSERVER_ERROR std_exception\n");
        return 1;
    }
}
