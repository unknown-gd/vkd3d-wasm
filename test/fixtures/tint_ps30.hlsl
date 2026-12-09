#include "tint.h"
sampler BASETEXTURE : register( s0 );
float4 main( float2 uv : TEXCOORD0 ) : COLOR
{
    return tex2D( BASETEXTURE, uv ) * TINT;
}
