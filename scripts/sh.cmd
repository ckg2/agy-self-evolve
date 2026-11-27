@echo off
shift
call "%~dp0hook_entry.cmd" %1 %2 %3 %4 %5 %6 %7 %8 %9
exit /b %ERRORLEVEL%
