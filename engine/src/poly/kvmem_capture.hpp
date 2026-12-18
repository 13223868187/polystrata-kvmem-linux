#pragma once
#include "strata/poly/kernels.hpp"
#include <cstdint>

namespace strata::poly {
void kvmem_capture_config(int64_t* device,const int64_t* values,void* stream);
void kvmem_pack_key_sums(const float* source,float* packed,int width,int groups,int layers,int source_groups,void* stream);
// cfg: logical/compact call starts, frame start/count, physical page count,
// first sample and sample count for this call. Indices are frame-relative rows.
void kvmem_page_mass(const float* query,const uint16_t* keys,Kvq8 q8,int dim,int heads,int kv_heads,
    int rows,const int64_t* cfg,const int32_t* map,float* mass,int stride,int layers,int block_tokens,void* stream,
    float* scratch=nullptr,size_t scratch_floats=0,float attention_scale=0);

enum class InklingKvMode : int { F16 = 0, Fp8 = 1, Q8_0 = 2 };

// Inkling conditional attention mass over visible KV pages (the non-KV sink is excluded).
void kvmem_inkling_page_mass(const float* query,const uint16_t* keys,const float* relative,const float* bias,
    int extent,const int64_t* logical_pages,int heads,int kv_heads,int rows,const int64_t* cfg,
    const int32_t* samples,float* mass,int stride,int slots,int block_tokens,void* stream,
    float* scratch,size_t scratch_floats,InklingKvMode kv_mode);

struct KvmemRowMove {
    uint32_t src_row;
    uint32_t dst_row;
    uint32_t rows;
};

// In-place left-shifting GPU compaction across all KV planes.
// Precondition: moves are sorted by ascending dst_row and ascending non-overlapping src_row, with dst_row < src_row.
void kvmem_compact_planes(uint8_t* const* device_planes,const size_t* device_strides,int n_planes,
    const KvmemRowMove* device_moves,int n_moves,void* stream);
}
