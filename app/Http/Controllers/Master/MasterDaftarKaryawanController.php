<?php

namespace App\Http\Controllers\Master;
use App\Http\Controllers\Controller;


use Illuminate\Http\Request;
use App\Models\NewMenu;
use App\Models\NewAksesMenu;
use App\Models\NewPeriode;
use App\Models\NewUsers;
use Illuminate\Support\Facades\DB;
// use App\Model\VWPerkiraan;

// use App\Http\Controllers\NewMenuController;

class MasterDaftarKaryawanController extends Controller
{

  public function index(Request $req) {

    // $users = DB::connection("SML")->select('select * from new_users');
    $periode = NewPeriode::where('user_id' , \Auth::User()->username)->first();
    $listData = DB::connection('SML')->select('SELECT * FROM dbKaryawan');


    $menul0 = app('App\Http\Controllers\NewMenuController')->getMenuL0(2);

    return view('master.masterdaftarkaryawan' , [
      "menul0" => $menul0,
      "periode" => $periode,
      // "users"=> $users,
      "listData" => $listData
    ]);

  }

  public function loadAll () {
    $listData = DB::connection('SML')->select('SELECT * FROM dbKaryawan');
    return $listData;
  }

  public function getNewKeyNIK () {
    $listData = DB::connection('SML')->select('select max(KeyNIK)KeyNIK from dbKaryawan');
    return $listData;
  }

  // Hanya Nama, NIK dan Alamat yang wajib. Kolom lain boleh kosong: Laravel mengubah string kosong
  // menjadi NULL, jadi di sini diganti nilai kosong sesuai tipe kolom dbKaryawan --
  // varchar => '', numeric (Tinggi/Berat) => 0, bit/tinyint/int (IsSales/Aktif/Produksi) => 0,
  // tanggal (TglLahir/TglMasuk, nullable) => NULL. KodeGdg/KodeCost (NOT NULL) diisi '' oleh query.
  private function nilaiKaryawan (Request $req) {
    $teks = function ($k) use ($req) { return trim((string) $req->input($k, '')); };
    $angka = function ($k) use ($req) { $v = trim((string) $req->input($k, '')); return is_numeric($v) ? $v + 0 : 0; };
    $tanggal = function ($k) use ($req) { $v = trim((string) $req->input($k, '')); return $v === '' ? null : $v; };

    return [
      'NamaLengkap' => $teks('NamaLengkap'),
      'Alamat' => $teks('Alamat'),
      'HP' => $teks('HP'),
      'KodePos' => $teks('KodePos'),
      'Kelamin' => $teks('Kelamin'),
      'KTP' => $teks('KTP'),
      'TempatLahir' => $teks('TempatLahir'),
      'Email' => $teks('Email'),
      'TanggalLahir' => $tanggal('TanggalLahir'),
      'Agama' => $teks('Agama'),
      'PendidikanAkhir' => $teks('PendidikanAkhir'),
      'Tinggi' => $angka('Tinggi'),
      'Berat' => $angka('Berat'),
      'TglMasuk' => $tanggal('TglMasuk'),
      'NPWP' => $teks('NPWP'),
      'Status' => $angka('Status'),
      'Aktif' => $angka('Aktif'),
      'Produksi' => $angka('Produksi'),
      'Penagih' => $teks('Penagih'),
    ];
  }

  private function cekWajibKaryawan ($nik, $nilai) {
    if ($nik === '') { return 'NIK harus diisi'; }
    if ($nilai['NamaLengkap'] === '') { return 'Nama Lengkap harus diisi'; }
    if ($nilai['Alamat'] === '') { return 'Alamat harus diisi'; }
    return '';
  }

  public function spAdd (Request $req) {
    $nilai = $this->nilaiKaryawan($req);
    $nik = trim((string) $req->Nik);
    $pesan = $this->cekWajibKaryawan($nik, $nilai);
    if ($pesan) {
      return $pesan;
    }
    if (strlen($nik) > 20) {
      return 'NIK maximal 20 angka.';
    }

    $check = DB::connection('SML')->select('SELECT * FROM dbKaryawan where NIK = :Nik' , ['Nik' => $nik]);

    if ($check) {
      return 'NIK sudah ada di database';
    }

    // KeyNIK dari form; kalau tidak valid (mis. tabel masih kosong) dihitung ulang di server.
    $keyNIK = is_numeric($req->keyNIK) ? (int) $req->keyNIK
      : ((int) (DB::connection('SML')->select('select max(KeyNIK) as k from dbKaryawan')[0]->k ?? 0)) + 1;
    $listData = DB::connection('SML')->update("insert into dbKaryawan (
      KeyNIK,
      NIK,
      Nama,
      AlamatKTP,
      TeleponHP,
      KodePosRmh,
      Kelamin,
      NomorKTP,
      TmpLahir,
      Email,
      TglLahir,
      Agama,
      KetPendAkhir,
      Tinggi,
      Berat,
      TglMasuk,
      NPWP,
      IsSales,
      Aktif,
      Produksi,
      KodeGdg,
      KodeCost,
      Penagih)
      values (
    :keyNIK,
    :Nik,
    :NamaLengkap,
    :Alamat,
    :HP,
    :KodePos,
    :Kelamin,
    :KTP,
    :TempatLahir,
    :Email,
    :TanggalLahir,
    :Agama,
    :PendidikanAkhir,
    :Tinggi,
    :Berat,
    :TglMasuk,
    :NPWP,
    :Status,
    :Aktif,
    :Produksi,
    '', '',
    :Penagih)" ,
  array_merge(['keyNIK' => $keyNIK, 'Nik' => $nik], $nilai));
    return 1;

  }

  public function spDelete (Request $req) {
    // $check = DB::connection('SML')->select('SELECT * FROM DBKOTA where KodeArea = :kode' , ['kode' => $req->kode]);
    //
    // if ($check) {
    //   return 'Area digunakkan di Master Kota';
    // }

    // Karyawan yang masih punya data Sales Cust / Target Sales (master Sales) tidak boleh dihapus -
    // keduanya terikat lewat KeyNIK, dulu tidak dicek.
    $karyawan = DB::connection('SML')->select('select KeyNIK from dbKaryawan where NIK = :Nik', ['Nik' => $req->Nik]);
    if ($karyawan) {
      $keynik = $karyawan[0]->KeyNIK;
      if (DB::connection('SML')->select('select top 1 1 as ada from DBSalesCustomer where KeyNik = :keynik', ['keynik' => $keynik])) {
        return 'Karyawan masih punya data Sales Customer';
      }
      if (DB::connection('SML')->select('select top 1 1 as ada from DbTargetsales where KeyNik = :keynik', ['keynik' => $keynik])) {
        return 'Karyawan masih punya data Target Sales';
      }
    }

    $delete = DB::connection('SML')->update('delete from dbKaryawan where NIK = :Nik', ['Nik'=>$req->Nik]);
    return $delete;
  }

  public function spEdit (Request $req) {
    $nilai = $this->nilaiKaryawan($req);
    $nik = trim((string) $req->Nik);
    $pesan = $this->cekWajibKaryawan($nik, $nilai);
    if ($pesan) {
      return $pesan;
    }

    DB::connection('SML')->update('update dbKaryawan set

    Nama = :NamaLengkap,
    AlamatKTP = :Alamat,
    TeleponHP = :HP,
    KodePosRmh = :KodePos,
    Kelamin = :Kelamin,
    NomorKTP = :KTP,
    TmpLahir = :TempatLahir,
    Email = :Email,
    TglLahir = :TanggalLahir,
    Agama = :Agama,
    KetPendAkhir = :PendidikanAkhir,
    Tinggi = :Tinggi,
    Berat = :Berat,
    TglMasuk = :TglMasuk,
    NPWP = :NPWP,
    IsSales = :Status,
    Aktif = :Aktif,
    Produksi = :Produksi,
    Penagih = :Penagih

    where NIK = :Nik' ,
    array_merge(['Nik' => $nik], $nilai));

    // update() mengembalikan jumlah baris yang berubah: 0 kalau tidak ada yang diubah. Itu bukan
    // kegagalan, jadi dibuat 1 supaya form tidak menampilkan "0" sebagai pesan peringatan.
    return 1;
  }

  public function spDetail (Request $req) {
    $detail = DB::connection('SML')->select('SELECT * FROM dbKaryawan where NIK = :Nik' , ['Nik' => $req->Nik]);
    return $detail;
  }



}
