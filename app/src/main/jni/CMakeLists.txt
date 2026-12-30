cmake_minimum_required(VERSION 3.18.1)
project(him_pty C)

add_library(him_pty SHARED him_pty.c)
target_compile_options(him_pty PRIVATE -Wall -O2)
