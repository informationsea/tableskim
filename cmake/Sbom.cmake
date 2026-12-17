# Writes a software bill of materials (SBOM) of TableSkim and the libraries
# bundled into it, as CycloneDX 1.6 JSON: tableskim.cdx.json in the
# generated directory (TABLESKIM_SBOM_FILE), installed next to
# THIRD_PARTY_LICENSES.txt and attached to each release. cmake/WebZip.cmake
# adds the web app's own packages to its copy.
#
# Like cmake/Licenses.cmake, every component is listed explicitly, and the
# configure fails when cmake/Dependencies.cmake declares a dependency that is
# not listed here (or in TABLESKIM_SBOM_NOT_SHIPPED), so that a new
# dependency is not left out. Where each one comes from (repository, commit
# and tag; or archive URL and SHA-256) is read from the declarations
# themselves, so those stay the only place to update. The libraries that
# OpenXLSX fetches for itself are read from their git checkouts, and libraries
# vendored inside FLTK and DuckDB are nested in their component, with a
# version where their headers give one. Components whose FetchContent source
# is absent (-DTABLESKIM_USE_SYSTEM_*=ON) are skipped: the system copy is
# not distributed by TableSkim.
include(FetchContent)
find_package(Git QUIET)

set(TABLESKIM_SBOM_FILE ${TABLESKIM_GENERATED_DIR}/tableskim.cdx.json)

# Declared in cmake/Dependencies.cmake but not linked into what is shipped.
set(TABLESKIM_SBOM_NOT_SHIPPED catch2)

# Escapes a string for JSON.
function(_tableskim_sbom_quote out value)
    string(REPLACE "\\" "\\\\" value "${value}")
    string(REPLACE "\"" "\\\"" value "${value}")
    string(REPLACE "\n" "\\n" value "${value}")
    string(REPLACE "\t" "\\t" value "${value}")
    set(${out} "\"${value}\"" PARENT_SCOPE)
endfunction()

# Percent-encodes a purl qualifier value.
function(_tableskim_sbom_purl_escape out value)
    string(REPLACE "%" "%25" value "${value}")
    string(REPLACE ":" "%3A" value "${value}")
    string(REPLACE "/" "%2F" value "${value}")
    string(REPLACE "?" "%3F" value "${value}")
    string(REPLACE "&" "%26" value "${value}")
    string(REPLACE "=" "%3D" value "${value}")
    set(${out} "${value}" PARENT_SCOPE)
endfunction()

# The declarations of cmake/Dependencies.cmake, without the lines that are
# comments (a commented-out declaration among them), keeping the tag in the
# comment after GIT_TAG.
file(READ ${CMAKE_CURRENT_LIST_DIR}/Dependencies.cmake _sbom_text)
set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS ${CMAKE_CURRENT_LIST_DIR}/Dependencies.cmake)
string(REGEX REPLACE "\n[ \t]*#[^\n]*" "" _sbom_text "${_sbom_text}")
string(REGEX MATCHALL "FetchContent_Declare\\([^)]*\\)" _sbom_decls "${_sbom_text}")
set(_sbom_declared "")
foreach(_sbom_decl IN LISTS _sbom_decls)
    if(NOT _sbom_decl MATCHES "FetchContent_Declare\\([ \t\r\n]*([A-Za-z0-9_.-]+)")
        message(FATAL_ERROR "Sbom.cmake: cannot read the declaration ${_sbom_decl}")
    endif()
    string(TOLOWER "${CMAKE_MATCH_1}" _sbom_name)
    list(APPEND _sbom_declared ${_sbom_name})
    if(_sbom_decl MATCHES "[ \t\r\n]GIT_REPOSITORY[ \t]+([^ \t\r\n]+)")
        set(_sbom_${_sbom_name}_git "${CMAKE_MATCH_1}")
        if(NOT _sbom_decl MATCHES "[ \t\r\n]GIT_TAG[ \t]+([0-9a-f]+)[ \t]*#[ \t]*([^ \t\r\n]+)")
            message(FATAL_ERROR "Sbom.cmake: ${_sbom_name} needs GIT_TAG <commit> # <tag>")
        endif()
        set(_sbom_${_sbom_name}_commit "${CMAKE_MATCH_1}")
        set(_sbom_${_sbom_name}_tag "${CMAKE_MATCH_2}")
    elseif(_sbom_decl MATCHES "[ \t\r\n]URL[ \t]+([^ \t\r\n]+)")
        set(_sbom_${_sbom_name}_url "${CMAKE_MATCH_1}")
        if(NOT _sbom_decl MATCHES "[ \t\r\n]URL_HASH[ \t]+SHA256=([0-9a-fA-F]+)")
            message(FATAL_ERROR "Sbom.cmake: ${_sbom_name} needs URL_HASH SHA256=<hash>")
        endif()
        string(TOLOWER "${CMAKE_MATCH_1}" _sbom_${_sbom_name}_sha256)
    else()
        message(FATAL_ERROR "Sbom.cmake: ${_sbom_name} has neither GIT_REPOSITORY nor URL")
    endif()
endforeach()

# Fills in the git source of a dependency that cmake/Dependencies.cmake does
# not declare (one that OpenXLSX fetches) from its checkout.
function(_tableskim_sbom_git_source name source_dir)
    if(NOT GIT_EXECUTABLE OR NOT EXISTS "${source_dir}/.git")
        return()
    endif()
    foreach(pair "commit;rev-parse;HEAD" "tag;describe;--tags;--exact-match"
                 "git;remote;get-url;origin")
        list(POP_FRONT pair field)
        execute_process(COMMAND "${GIT_EXECUTABLE}" ${pair}
            WORKING_DIRECTORY "${source_dir}"
            RESULT_VARIABLE result OUTPUT_VARIABLE value
            OUTPUT_STRIP_TRAILING_WHITESPACE ERROR_QUIET)
        if(result EQUAL 0 AND value)
            set(_sbom_${name}_${field} "${value}" PARENT_SCOPE)
        endif()
    endforeach()
endfunction()

set(_sbom_top_refs "")

# tableskim_sbom_add(<FetchContent name> NAME <name> LICENSE <SPDX expression>
#     [TYPE <type>] [PARENT <FetchContent name>] [REF <bom-ref>]
#     [VERSION <version>] [VERSION_FILE <file> VERSION_REGEX <regex>]
#     [DESCRIPTION <text>] [NOTES <text>])
#
# VERSION_FILE is relative to the sources. With PARENT, the component is a
# library vendored in the parent's sources: it is nested in the parent's
# component and has no source of its own. Otherwise the source comes from the
# declaration in cmake/Dependencies.cmake or the checkout. VERSION_REGEX's
# groups, joined by dots, give the version from VERSION_FILE, ahead of the
# one taken from the tag or the archive name. NOTES says how the copy differs
# from the original (CycloneDX pedigree).
function(tableskim_sbom_add fetch)
    cmake_parse_arguments(ARG ""
        "NAME;LICENSE;TYPE;PARENT;REF;VERSION;VERSION_FILE;VERSION_REGEX;DESCRIPTION;NOTES" "" ${ARGN})
    string(TOLOWER "${fetch}" fetch)
    set(owner "${fetch}")
    if(ARG_PARENT)
        string(TOLOWER "${ARG_PARENT}" owner)
    endif()
    FetchContent_GetProperties(${owner} SOURCE_DIR source_dir)
    if(NOT source_dir)
        return()
    endif()
    if(NOT ARG_TYPE)
        set(ARG_TYPE library)
    endif()
    if(NOT ARG_REF)
        set(ARG_REF "${fetch}")
        if(ARG_PARENT)
            set(ARG_REF "${owner}/${fetch}")
        endif()
    endif()

    if(NOT ARG_PARENT AND NOT DEFINED _sbom_${fetch}_git AND NOT DEFINED _sbom_${fetch}_url)
        _tableskim_sbom_git_source(${fetch} "${source_dir}")
    endif()
    set(git "${_sbom_${fetch}_git}")
    set(commit "${_sbom_${fetch}_commit}")
    set(tag "${_sbom_${fetch}_tag}")
    set(url "${_sbom_${fetch}_url}")
    set(sha256 "${_sbom_${fetch}_sha256}")
    if(ARG_PARENT)
        # Its name may be that of a dependency of TableSkim's own (zlib).
        foreach(field git commit tag url sha256)
            set(${field} "")
        endforeach()
    endif()

    set(version "${ARG_VERSION}")
    if(ARG_VERSION_FILE)
        set(path "${source_dir}/${ARG_VERSION_FILE}")
        if(NOT EXISTS "${path}")
            message(FATAL_ERROR "Sbom.cmake: version file of ${ARG_NAME} not found: ${path}")
        endif()
        set_property(DIRECTORY APPEND PROPERTY CMAKE_CONFIGURE_DEPENDS "${path}")
        file(READ "${path}" content)
        if(NOT content MATCHES "${ARG_VERSION_REGEX}")
            message(FATAL_ERROR "Sbom.cmake: no version of ${ARG_NAME} in ${path}")
        endif()
        set(version "${CMAKE_MATCH_1}")
        foreach(group RANGE 2 9)
            if(NOT "${CMAKE_MATCH_${group}}" STREQUAL "")
                string(APPEND version ".${CMAKE_MATCH_${group}}")
            endif()
        endforeach()
    elseif(NOT version AND tag)
        string(REGEX REPLACE "^(release-|v)" "" version "${tag}")
    elseif(NOT version AND url MATCHES "-([0-9][0-9.]*[0-9])\\.(tar\\.[a-z0-9]+|tgz|zip)$")
        set(version "${CMAKE_MATCH_1}")
    endif()
    if(NOT ARG_PARENT AND NOT version)
        message(WARNING "Sbom.cmake: the version of ${ARG_NAME} is unknown")
    endif()

    # Package URL: the GitHub repository and tag, else the archive.
    set(purl "")
    if(git MATCHES "^https://github\\.com/([^/]+)/([^/]+)$" AND tag)
        set(owner_name "${CMAKE_MATCH_1}")
        string(REGEX REPLACE "\\.git$" "" repo "${CMAKE_MATCH_2}")
        string(TOLOWER "pkg:github/${owner_name}/${repo}" purl)
        string(APPEND purl "@${tag}")
    elseif(url MATCHES "^https://github\\.com/([^/]+)/([^/]+)/releases/download/([^/]+)/")
        string(TOLOWER "pkg:github/${CMAKE_MATCH_1}/${CMAKE_MATCH_2}" purl)
        string(APPEND purl "@${CMAKE_MATCH_3}")
    elseif(url AND version)
        _tableskim_sbom_purl_escape(escaped "${url}")
        set(purl "pkg:generic/${fetch}@${version}?download_url=${escaped}")
    endif()

    _tableskim_sbom_quote(value "${ARG_TYPE}")
    string(JSON json SET "{}" type "${value}")
    _tableskim_sbom_quote(value "${ARG_REF}")
    string(JSON json SET "${json}" bom-ref "${value}")
    _tableskim_sbom_quote(value "${ARG_NAME}")
    string(JSON json SET "${json}" name "${value}")
    if(version)
        _tableskim_sbom_quote(value "${version}")
        string(JSON json SET "${json}" version "${value}")
    endif()
    if(ARG_DESCRIPTION)
        _tableskim_sbom_quote(value "${ARG_DESCRIPTION}")
        string(JSON json SET "${json}" description "${value}")
    elseif(ARG_PARENT)
        set(parent_name "${_sbom_name_${owner}}")
        _tableskim_sbom_quote(value "Vendored in the sources of ${parent_name}")
        string(JSON json SET "${json}" description "${value}")
    endif()
    _tableskim_sbom_quote(value "${ARG_LICENSE}")
    string(JSON json SET "${json}" licenses "[{\"expression\": ${value}}]")
    if(purl)
        _tableskim_sbom_quote(value "${purl}")
        string(JSON json SET "${json}" purl "${value}")
    endif()
    if(sha256)
        string(JSON json SET "${json}" hashes "[{\"alg\": \"SHA-256\", \"content\": \"${sha256}\"}]")
    endif()
    if(git)
        _tableskim_sbom_quote(value "${git}")
        set(comment "")
        if(commit)
            set(comment "commit ${commit}")
            if(tag)
                string(APPEND comment " (tag ${tag})")
            endif()
            _tableskim_sbom_quote(comment "${comment}")
            set(comment ", \"comment\": ${comment}")
        endif()
        string(JSON json SET "${json}" externalReferences
            "[{\"type\": \"vcs\", \"url\": ${value}${comment}}]")
    elseif(url)
        _tableskim_sbom_quote(value "${url}")
        string(JSON json SET "${json}" externalReferences
            "[{\"type\": \"distribution\", \"url\": ${value}, \"hashes\": [{\"alg\": \"SHA-256\", \"content\": \"${sha256}\"}]}]")
    endif()
    if(ARG_NOTES)
        _tableskim_sbom_quote(value "${ARG_NOTES}")
        string(JSON json SET "${json}" pedigree "{\"notes\": ${value}}")
    endif()

    set(_sbom_json_${ARG_REF} "${json}" PARENT_SCOPE)
    if(ARG_PARENT)
        set(children "${_sbom_children_${owner}}")
        list(APPEND children "${ARG_REF}")
        set(_sbom_children_${owner} "${children}" PARENT_SCOPE)
    else()
        set(_sbom_name_${fetch} "${ARG_NAME}" PARENT_SCOPE)
        set(refs "${_sbom_top_refs}")
        list(APPEND refs "${ARG_REF}")
        set(_sbom_top_refs "${refs}" PARENT_SCOPE)
    endif()
    set(listed "${_sbom_listed}")
    list(APPEND listed "${fetch}")
    set(_sbom_listed "${listed}" PARENT_SCOPE)
endfunction()

tableskim_sbom_add(fltk NAME FLTK LICENSE "LGPL-2.0-only WITH FLTK-exception")
tableskim_sbom_add(libpng PARENT fltk NAME libpng LICENSE libpng-2.0
    VERSION_FILE png/png.h VERSION_REGEX "#define PNG_LIBPNG_VER_STRING \"([^\"]+)\"")
tableskim_sbom_add(libjpeg PARENT fltk NAME libjpeg LICENSE IJG
    VERSION_FILE jpeg/jversion.h VERSION_REGEX "#define JVERSION[ \t]+\"([^ \"]+)")
tableskim_sbom_add(zlib PARENT fltk NAME zlib LICENSE Zlib
    VERSION_FILE zlib/zlib.h VERSION_REGEX "#define ZLIB_VERSION \"([^\"]+)\"")
tableskim_sbom_add(nanosvg PARENT fltk NAME nanosvg LICENSE Zlib)
if(UNIX AND NOT APPLE)
    tableskim_sbom_add(libdecor PARENT fltk NAME libdecor LICENSE MIT)
endif()

tableskim_sbom_add(duckdb NAME DuckDB LICENSE MIT VERSION ${DUCKDB_VERSION})
# DuckDB's own third_party/ directory, as in cmake/Licenses.cmake.
foreach(entry IN ITEMS
        "brotli|MIT" "concurrentqueue|BSD-2-Clause OR BSL-1.0" "fast_float|MIT"
        "fastpforlib|Apache-2.0" "fmt|MIT" "fsst|MIT" "httplib|MIT"
        "hyperloglog|MIT" "jaro_winkler|MIT" "jemalloc|BSD-2-Clause"
        "libpg_query|BSD-3-Clause" "lz4|BSD-2-Clause"
        "mbedtls|Apache-2.0 OR GPL-2.0-or-later" "miniz|MIT" "parquet|Apache-2.0"
        "pcg|MIT" "pdqsort|Zlib" "re2|BSD-3-Clause" "ska_sort|BSL-1.0"
        "skiplist|MIT" "snappy|BSD-3-Clause" "snowball|BSD-3-Clause"
        "tdigest|Apache-2.0" "thrift|Apache-2.0" "utf8proc|MIT AND Unicode-DFS-2015"
        "vergesort|MIT" "yyjson|MIT" "zstd|BSD-3-Clause")
    string(REPLACE "|" ";" entry "${entry}")
    list(GET entry 0 name)
    list(GET entry 1 license)
    set(version_args "")
    if(name STREQUAL "httplib")
        set(version_args VERSION_FILE third_party/httplib/httplib.hpp
            VERSION_REGEX "#define CPPHTTPLIB_VERSION \"([^\"]+)\"")
    elseif(name STREQUAL "lz4")
        set(version_args VERSION_FILE third_party/lz4/lz4.hpp VERSION_REGEX
            "#define LZ4_VERSION_MAJOR +([0-9]+).*#define LZ4_VERSION_MINOR +([0-9]+).*#define LZ4_VERSION_RELEASE +([0-9]+)")
    elseif(name STREQUAL "mbedtls")
        set(version_args VERSION_FILE third_party/mbedtls/include/mbedtls/build_info.h
            VERSION_REGEX "#define MBEDTLS_VERSION_STRING +\"([^\"]+)\"")
    elseif(name STREQUAL "yyjson")
        set(version_args VERSION_FILE third_party/yyjson/include/yyjson.hpp
            VERSION_REGEX "#define YYJSON_VERSION_STRING \"([^\"]+)\"")
    elseif(name STREQUAL "zstd")
        set(version_args VERSION_FILE third_party/zstd/include/zstd.h VERSION_REGEX
            "#define ZSTD_VERSION_MAJOR +([0-9]+).*#define ZSTD_VERSION_MINOR +([0-9]+).*#define ZSTD_VERSION_RELEASE +([0-9]+)")
    endif()
    tableskim_sbom_add(${name} PARENT duckdb NAME ${name} LICENSE "${license}" ${version_args})
endforeach()

tableskim_sbom_add(sqlite NAME SQLite LICENSE blessing
    VERSION_FILE sqlite3.h VERSION_REGEX "#define SQLITE_VERSION +\"([^\"]+)\"")
tableskim_sbom_add(openxlsx NAME OpenXLSX LICENSE BSD-3-Clause
    NOTES "Patched by cmake/patches/openxlsx.cmake: fixes for reading numbers and inline strings, and for memory errors")
# Fetched by OpenXLSX itself (Boost.Nowide on Windows only).
tableskim_sbom_add(miniz_fetch NAME miniz LICENSE MIT REF miniz)
tableskim_sbom_add(pugixml_fetch NAME pugixml LICENSE MIT REF pugixml)
FetchContent_GetProperties(openxlsx SOURCE_DIR _sbom_openxlsx_dir)
FetchContent_GetProperties(nowide_fetch SOURCE_DIR _sbom_nowide_dir)
if(_sbom_nowide_dir AND NOT EXISTS "${_sbom_nowide_dir}/.git")
    # The standalone archive (OPENXLSX_NOWIDE_STANDALONE), as OpenXLSX names it.
    file(READ "${_sbom_openxlsx_dir}/CMakeLists.txt" _sbom_text)
    if(_sbom_text MATCHES "set\\( *NOWIDE_URL_PARAM +\"([^\"]+)\" *\\)")
        set(_sbom_nowide_fetch_url "${CMAKE_MATCH_1}")
    endif()
    if(_sbom_text MATCHES "set\\( *NOWIDE_URL_HASH_PARAM +\"SHA256=([0-9a-fA-F]+)\" *\\)")
        string(TOLOWER "${CMAKE_MATCH_1}" _sbom_nowide_fetch_sha256)
    endif()
    if(_sbom_nowide_fetch_url MATCHES "_v([0-9][0-9.]*[0-9])\\.tar\\.gz$")
        set(_sbom_nowide_version VERSION ${CMAKE_MATCH_1})
    endif()
endif()
tableskim_sbom_add(nowide_fetch NAME Boost.Nowide LICENSE BSL-1.0 REF nowide ${_sbom_nowide_version})
tableskim_sbom_add(csv-parser NAME csv-parser LICENSE MIT)
tableskim_sbom_add(ftxui NAME FTXUI LICENSE MIT)
tableskim_sbom_add(cli11 NAME CLI11 LICENSE BSD-3-Clause)
tableskim_sbom_add(spdlog NAME spdlog LICENSE MIT)
tableskim_sbom_add(zlib NAME zlib LICENSE Zlib)
tableskim_sbom_add(bzip2 NAME bzip2 LICENSE bzip2-1.0.6)
tableskim_sbom_add(xz NAME "liblzma (XZ Utils)" LICENSE 0BSD)
tableskim_sbom_add(zstd NAME Zstandard LICENSE "BSD-3-Clause OR GPL-2.0-only")
tableskim_sbom_add(expat NAME Expat LICENSE MIT)
tableskim_sbom_add(re2 NAME RE2 LICENSE BSD-3-Clause)
tableskim_sbom_add(absl NAME Abseil LICENSE Apache-2.0)

foreach(_sbom_name IN LISTS _sbom_declared)
    if(NOT _sbom_name IN_LIST _sbom_listed AND NOT _sbom_name IN_LIST TABLESKIM_SBOM_NOT_SHIPPED)
        FetchContent_GetProperties(${_sbom_name} SOURCE_DIR _sbom_dir)
        if(_sbom_dir)
            message(FATAL_ERROR "Sbom.cmake: ${_sbom_name} is declared in cmake/Dependencies.cmake "
                "but not listed in the SBOM; add it here (or to TABLESKIM_SBOM_NOT_SHIPPED)")
        endif()
    endif()
endforeach()

# Fonts embedded into the GUI (gui.fl), kept in src/fonts/.
set(_sbom_fonts "")
if(TABLESKIM_BUILD_GUI)
    foreach(entry IN ITEMS
            "font-biz-udpgothic|BIZ UDPGothic|BIZUDPGothic-Regular.ttf, BIZUDPGothic-Bold.ttf"
            "font-m-plus-1-code|M PLUS 1 Code|MPLUS1Code-Regular.ttf, MPLUS1Code-Bold.ttf")
        string(REPLACE "|" ";" entry "${entry}")
        list(GET entry 0 ref)
        list(GET entry 1 name)
        list(GET entry 2 files)
        string(JSON json SET "{}" type "\"file\"")
        string(JSON json SET "${json}" bom-ref "\"${ref}\"")
        string(JSON json SET "${json}" name "\"${name}\"")
        string(JSON json SET "${json}" description "\"Font embedded into the GUI (src/fonts/${files})\"")
        string(JSON json SET "${json}" licenses "[{\"expression\": \"OFL-1.1\"}]")
        set(_sbom_json_${ref} "${json}")
        list(APPEND _sbom_top_refs ${ref})
    endforeach()
endif()

# Assemble the document: the components, with the vendored libraries nested
# in their parent, and TableSkim depending on each.
set(_sbom_components "[]")
set(_sbom_depends "")
foreach(_sbom_ref IN LISTS _sbom_top_refs)
    set(_sbom_json "${_sbom_json_${_sbom_ref}}")
    if(_sbom_children_${_sbom_ref})
        set(_sbom_nested "[]")
        foreach(_sbom_child IN LISTS _sbom_children_${_sbom_ref})
            string(JSON _sbom_length LENGTH "${_sbom_nested}")
            string(JSON _sbom_nested SET "${_sbom_nested}" ${_sbom_length} "${_sbom_json_${_sbom_child}}")
        endforeach()
        string(JSON _sbom_json SET "${_sbom_json}" components "${_sbom_nested}")
    endif()
    string(JSON _sbom_length LENGTH "${_sbom_components}")
    string(JSON _sbom_components SET "${_sbom_components}" ${_sbom_length} "${_sbom_json}")
    list(APPEND _sbom_depends "\"${_sbom_ref}\"")
endforeach()
list(JOIN _sbom_depends ", " _sbom_depends)

string(TIMESTAMP _sbom_timestamp "%Y-%m-%dT%H:%M:%SZ" UTC)
set(_sbom_document "{
  \"bomFormat\": \"CycloneDX\",
  \"specVersion\": \"1.6\",
  \"version\": 1,
  \"metadata\": {
    \"timestamp\": \"${_sbom_timestamp}\",
    \"tools\": {\"components\": [{\"type\": \"application\", \"name\": \"CMake\", \"version\": \"${CMAKE_VERSION}\", \"description\": \"cmake/Sbom.cmake\"}]},
    \"component\": {
      \"type\": \"application\",
      \"bom-ref\": \"tableskim\",
      \"name\": \"TableSkim\",
      \"version\": \"${PROJECT_VERSION}\",
      \"description\": \"A lightweight viewer for tabular files\",
      \"licenses\": [{\"expression\": \"AGPL-3.0-only\"}],
      \"purl\": \"pkg:github/informationsea/tableskim@v${PROJECT_VERSION}\",
      \"externalReferences\": [
        {\"type\": \"vcs\", \"url\": \"https://github.com/informationsea/tableskim\"},
        {\"type\": \"website\", \"url\": \"https://informationsea.github.io/tableskim/\"}
      ]
    }
  },
  \"components\": [],
  \"dependencies\": [{\"ref\": \"tableskim\", \"dependsOn\": [${_sbom_depends}]}]
}")
string(JSON _sbom_document SET "${_sbom_document}" components "${_sbom_components}")
# A serial number of its own for each document written, as CycloneDX asks.
string(UUID _sbom_uuid NAMESPACE 6ba7b811-9dad-11d1-80b4-00c04fd430c8
    NAME "${_sbom_document}" TYPE SHA1)
string(JSON _sbom_document SET "${_sbom_document}" serialNumber "\"urn:uuid:${_sbom_uuid}\"")
file(WRITE ${TABLESKIM_SBOM_FILE} "${_sbom_document}\n")
