# Run in FLTK's source directory at every configure (see Dependencies.cmake).
# The file is written only when it is not patched yet.
#
# FL/math.h of FLTK 1.4.5 defines rint() and copysign() on Windows, which
# recent versions of MSVC reject (error C2169: 'copysign': intrinsic function,
# cannot be defined). Visual Studio 2013 and later have both, so they are left
# out there, as FLTK does since its commit a4b9c297; drop this patch with the
# first release that has it.

set(file FL/math.h)
set(from "#  if (defined(_WIN32) || defined(CRAY)) && !defined(__MINGW32__)\n")
set(to "#  if (defined(_WIN32) || defined(CRAY)) && !defined(__MINGW32__) && (!defined(_MSC_VER) || _MSC_VER < 1800)\n")

file(READ ${file} content)
string(FIND "${content}" "${to}" found)
if(NOT found EQUAL -1)
    return()
endif()
string(FIND "${content}" "${from}" found)
if(found EQUAL -1)
    message(FATAL_ERROR "Could not patch ${file}; check the FLTK version")
endif()
string(REPLACE "${from}" "${to}" content "${content}")
file(WRITE ${file} "${content}")
